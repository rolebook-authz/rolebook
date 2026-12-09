import "./setup-dom.js";
import { afterEach, describe, expect, test } from "bun:test";
import { createSharingClient, type WireMutationResult } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createFixture, owner } from "../../client/tests/fixture.js";
import { createFixture as createHierarchyFixture } from "../../sharing-sqlite/tests/inheritance-contract-fixture.js";
import {
	createPolicyLab,
	editor,
	invitee,
	projectRef,
} from "../../sharing/tests/policy-harness.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import {
	AuditLog,
	InviteMember,
	MembersList,
	OwnershipTransfer,
	SharingProvider,
	type SharingProviderProps,
} from "../src/index.js";
import { httpError, project, scope } from "./helpers.js";

const actions = {
	members: "manage_members",
	invitations: "manage_invitations",
	ownership: "transfer_ownership",
} as const;
const roles = [
	{ value: "viewer", label: "Viewer" },
	{ value: "editor", label: "Editor" },
];

/** Reads from the real server as the owner; `execute` can be scripted. */
function ownerClient(
	executeAnswers?: (WireMutationResult | Error)[],
): SharingKitClient & { sent: unknown[] } {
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
	return {
		sent,
		describeAccess: (input) => real.describeAccess(input),
		permissions: (input) => real.permissions(input),
		auditHistory: (input) => real.auditHistory(input),
		execute: async (command) => {
			sent.push(command);
			if (executeAnswers === undefined) return real.execute(command);
			const answer = executeAnswers.shift();
			if (answer === undefined) return real.execute(command);
			if (answer instanceof Error) throw answer;
			return answer;
		},
	};
}

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	root = undefined;
});

async function render(node: ReactNode): Promise<HTMLElement> {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () => root?.render(node));
	await settle();
	return container;
}

async function settle(): Promise<void> {
	for (let index = 0; index < 5; index += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
		});
	}
}

function provider(
	client: SharingKitClient,
	children: ReactNode,
	extra: Partial<SharingProviderProps> = {},
) {
	return (
		<SharingProvider
			client={client}
			scope={scope}
			actions={actions}
			intentStore={createMemoryIntentStore()}
			{...extra}
		>
			{children}
		</SharingProvider>
	);
}

function button(within: HTMLElement, name: string): HTMLButtonElement {
	const found = [...within.querySelectorAll("button")].find(
		(element) => element.textContent === name,
	);
	if (found === undefined) throw new Error(`no button "${name}" in: ${within.textContent}`);
	return found;
}

function labelled(within: HTMLElement, text: string): HTMLElement {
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

async function key(element: Element, keyName: string, shiftKey = false): Promise<void> {
	await act(async () => {
		element.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, shiftKey, bubbles: true }));
	});
}

/** Set a value the way a user does, past React's value tracker, and fire `input`. */
async function type(input: HTMLInputElement, value: string): Promise<void> {
	let prototype: object | null = Object.getPrototypeOf(input);
	let setter: ((this: HTMLInputElement, value: string) => void) | undefined;
	while (prototype !== null && setter === undefined) {
		setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
		prototype = Object.getPrototypeOf(prototype);
	}
	await act(async () => {
		input.focus();
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		// Under happy-dom, React may take its keyup-based input path; either event reports the value.
		input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
	});
}

function status(within: HTMLElement): string {
	return within.querySelector("output[aria-live=polite]")?.textContent ?? "";
}

describe("MembersList", () => {
	test("labelled table and controls from an allowed hint", async () => {
		const view = await render(
			provider(ownerClient(), <MembersList resource={project} roles={roles} />),
		);
		expect(view.querySelector("section")?.getAttribute("aria-labelledby")).toBeTruthy();
		expect(view.querySelector("caption")?.textContent).toBe(
			"Owner and members of project:project_1",
		);
		expect(labelled(view, "Role for user:viewer").tagName).toBe("SELECT");
		expect(labelled(view, "Access end for user:editor").getAttribute("type")).toBe(
			"datetime-local",
		);
		expect(button(view, "Remove user:viewer")).toBeTruthy();
		expect(view.querySelector("output[aria-live=polite]")).not.toBeNull();
	});

	test.each(["current", "old-server"])(
		"the %s HTTP client renders the folder role on its document",
		async (serverVersion) => {
			const fixture = await createHierarchyFixture();
			const tenantId = "tenant_a";
			const actor = { type: "user", id: "operator" };
			const folder = { type: "folder", id: "r1" };
			const resource = { type: "document", id: "d1" };
			try {
				await fixture.create(tenantId, folder, null);
				await fixture.create(tenantId, resource, folder);
				const result = await fixture.sharing.forTenant({ tenantId, actor }).execute({
					kind: "grantRole",
					resource: folder,
					subject: { type: "user", id: "alice" },
					role: "viewer",
					idempotencyKey: "grant-folder",
				});
				expect(result.ok).toBe(true);
				const handler = createSharingHandler({
					sharing: fixture.sharing,
					getContext: () => ({ tenantId, actor }),
				});
				const operations: string[] = [];
				const client = createSharingClient({
					baseUrl: "http://app.test",
					fetch: (input, init) => {
						const path = new URL(input).pathname;
						const op = path.slice(path.lastIndexOf("/") + 1);
						operations.push(op);
						if (serverVersion === "old-server" && op === "sharing.describeAccessDetails")
							return Promise.resolve(new Response(null, { status: 404 }));
						return handler(new Request(input, init));
					},
				});
				const view = await render(
					provider(
						client,
						<MembersList
							resource={resource}
							roles={[{ value: "viewer", label: "Document reviewer" }]}
						/>,
						{
							scope: { tenant: tenantId, actor: "user:operator", policy: "hierarchy" },
							describeSubject: (subject) => `Person ${subject.id}`,
						},
					),
				);
				const deadline = Date.now() + 3000;
				while (!view.textContent?.includes("Person alice") && Date.now() < deadline) await settle();
				const row = [...view.querySelectorAll("tbody tr")].find((item) =>
					item.textContent?.includes("Person alice"),
				);
				expect(row?.textContent).toContain("folder:r1");
				expect(row?.querySelector("td")?.textContent).toBe("viewer");
				expect(operations.filter((op) => op !== "sharing.permissions")).toEqual(
					serverVersion === "old-server"
						? ["sharing.describeAccessDetails", "sharing.describeInheritedAccess"]
						: ["sharing.describeAccessDetails"],
				);
				expect(row?.querySelector("button,select,input")).toBeNull();
			} finally {
				await fixture.close();
			}
		},
	);

	test("a retired custom role is labelled on both the member and the pending invitation over HTTP", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		const name = "custom:reader";
		const named = { tenantId: "tenant_a", resourceType: "project", name, actor: owner } as const;
		const defined = await lab.sharing.customRoles.define({
			...named,
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: "0",
		});
		if (!defined.ok) throw new Error(defined.code);
		const tenant = lab.tenant(owner);
		expect(
			(
				await tenant.execute({
					kind: "grantRole",
					role: name,
					resource: projectRef,
					subject: editor,
					idempotencyKey: "member",
				})
			).ok,
		).toBe(true);
		expect(
			(
				await tenant.execute({
					kind: "issueInvitation",
					role: name,
					resource: projectRef,
					recipient: { type: "subject", subject: invitee },
					expiresAt: new Date(lab.now().getTime() + 3600000),
					idempotencyKey: "invite",
				})
			).ok,
		).toBe(true);
		expect(
			(await lab.sharing.customRoles.remove({ ...named, expectedRevision: defined.revision })).ok,
		).toBe(true);
		const handler = createSharingHandler({
			sharing: lab.sharing,
			getContext: () => ({ tenantId: "tenant_a", actor: owner }),
		});
		const client = createSharingClient({
			baseUrl: "http://app.test",
			fetch: (input, init) => handler(new Request(input, init)),
		});
		const view = await render(
			provider(client, <MembersList resource={projectRef} roles={roles} />),
		);
		const member = [...view.querySelectorAll("tbody tr")].find((row) =>
			row.textContent?.includes("user:editor"),
		);
		const pending = [...view.querySelectorAll("li")].find((row) =>
			row.textContent?.includes("user:invitee"),
		);
		expect(member?.textContent).toContain("(role unavailable)");
		expect(pending?.textContent).toContain("(role unavailable)");
	});

	test.each(["denied", "stale-revision"])(
		"the %s HTTP response keeps member controls hidden",
		async (mode) => {
			const fixture = createFixture();
			const handler = createSharingHandler({
				sharing: fixture.sharing,
				getContext: () =>
					fixture.context(mode === "denied" ? { type: "user", id: "outsider" } : owner),
			});
			const client = createSharingClient({
				baseUrl: "http://app.test",
				fetch: async (input, init) => {
					const response = await handler(new Request(input, init));
					if (mode !== "stale-revision" || !input.endsWith("sharing.permissions")) return response;
					const result = await response.json();
					result.permissions.sharingRevision = "old";
					return Response.json(result);
				},
			});
			const view = await render(provider(client, <MembersList resource={project} roles={roles} />));
			expect(view.textContent).toContain(
				mode === "denied" ? "cannot view who has access" : "Access could not be loaded",
			);
			expect(view.querySelector("table,select,[data-rolebook-remove]")).toBeNull();
		},
	);

	test("inherited rows render read-only and unavailable roles are labelled", async () => {
		const base = ownerClient();
		const client: SharingKitClient = {
			...base,
			describeAccessDetails: async (input) => {
				const direct = await base.describeAccess(input);
				if (!direct.ok) return direct;
				return {
					ok: true,
					code: "DESCRIBED",
					access: {
						direct: {
							...direct.access,
							members: direct.access.members.map((member, index) =>
								index === 0 ? { ...member, roleUnavailable: true as const } : member,
							),
						},
						inherited: [
							{
								from: { type: "folder", id: "folder_1" },
								depth: 1,
								subject: { type: "user", id: "viewer" },
								role: "editor",
							},
							{
								from: { type: "folder", id: "folder_2" },
								depth: 2,
								subject: { type: "user", id: "viewer" },
								role: "legacy",
								roleUnavailable: true,
							},
						],
					},
				};
			},
		};
		const view = await render(
			provider(client, <MembersList resource={project} roles={roles} />, {
				describeSubject: (subject) => `Person ${subject.id}`,
			}),
		);
		expect(view.textContent).toContain("Inherited access");
		expect(view.textContent).toContain("parent role's rules decide");
		expect(view.textContent).toContain("folder:folder_1");
		expect(view.textContent).toContain("folder:folder_2");
		// The direct member and the unavailable inherited row are explicitly labelled.
		expect(view.textContent?.match(/\(role unavailable\)/g)).toHaveLength(2);
		// Inherited rows are display-only: one table is the direct list (with controls), the
		// inherited table holds no button or select.
		const tables = [...view.querySelectorAll("table")];
		expect(tables).toHaveLength(2);
		expect(tables[1]?.querySelectorAll("button, select, input")).toHaveLength(0);
		expect(tables[1]?.querySelectorAll("tbody tr")).toHaveLength(2);
		// Direct controls still target only the direct grants.
		expect(button(view, "Remove Person viewer")).toBeTruthy();
	});

	test("no control without an allowed hint unless offerWithoutHint; not_allowed never", async () => {
		const unmapped = await render(
			provider(ownerClient(), <MembersList resource={project} roles={roles} />, { actions: {} }),
		);
		expect(unmapped.querySelectorAll("select")).toHaveLength(0);
		await act(async () => root?.unmount());
		const offered = await render(
			provider(ownerClient(), <MembersList resource={project} roles={roles} />, {
				actions: {},
				offerWithoutHint: true,
			}),
		);
		expect(offered.querySelectorAll("select").length).toBeGreaterThan(0);
		expect(offered.textContent).toContain("Permission could not be confirmed");
	});

	test("revoke dialog: focus to Cancel, Tab trapped, Escape closes and returns focus", async () => {
		const client = ownerClient();
		const view = await render(provider(client, <MembersList resource={project} roles={roles} />));
		const opener = button(view, "Remove user:viewer");
		opener.focus();
		await click(opener);
		const dialog = view.querySelector("dialog[aria-modal=true]") as HTMLElement;
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
			"Remove user:viewer?",
		);
		const [cancel, confirm] = [...dialog.querySelectorAll("button")] as [
			HTMLButtonElement,
			HTMLButtonElement,
		];
		expect(document.activeElement).toBe(cancel);
		confirm.focus();
		await key(confirm, "Tab");
		expect(document.activeElement).toBe(cancel);
		await key(cancel, "Tab", true);
		expect(document.activeElement).toBe(confirm);
		await key(dialog, "Escape");
		expect(view.querySelector("dialog[aria-modal=true]")).toBeNull();
		expect(document.activeElement).toBe(opener);
		expect(client.sent).toHaveLength(0);
	});

	test("confirmed revoke is announced politely", async () => {
		const client = ownerClient();
		const view = await render(provider(client, <MembersList resource={project} roles={roles} />));
		await click(button(view, "Remove user:viewer"));
		await click(
			button(view.querySelector("dialog[aria-modal=true]") as HTMLElement, "Remove user:viewer"),
		);
		expect(client.sent).toHaveLength(1);
		expect(status(view)).toBe("Done.");
	});

	test("a refusal is a focused alert with a local message, never server text", async () => {
		const client = ownerClient([httpError(400, "INVALID_REQUEST")]);
		const view = await render(provider(client, <MembersList resource={project} roles={roles} />));
		await click(button(view, "Remove user:viewer"));
		await click(
			button(view.querySelector("dialog[aria-modal=true]") as HTMLElement, "Remove user:viewer"),
		);
		const alert = view.querySelector("[role=alert][tabindex='-1']") as HTMLElement;
		expect(alert.textContent).toBe("The request was not valid.");
		expect(document.activeElement).toBe(alert);
		expect(view.textContent?.includes("server text")).toBe(false);
	});

	test("an unknown outcome is listed; abandoning needs the dialog and keeps it recorded", async () => {
		const client = ownerClient([httpError(0, "TIMEOUT")]);
		const view = await render(provider(client, <MembersList resource={project} roles={roles} />));
		await click(button(view, "Remove user:viewer"));
		await click(
			button(view.querySelector("dialog[aria-modal=true]") as HTMLElement, "Remove user:viewer"),
		);
		expect((view.querySelector("[role=alert]") as HTMLElement).textContent).toContain(
			"could not confirm",
		);
		expect(view.textContent).toContain("Changes waiting for confirmation");
		expect(view.textContent).not.toContain("Retry Remove member");
		await click(button(view, "Stop waiting for Remove member"));
		const dialog = view.querySelector("dialog[aria-modal=true]") as HTMLElement;
		expect(document.activeElement?.textContent).toBe("Cancel");
		await click(button(dialog, "Stop waiting for Remove member"));
		expect(status(view)).toContain("Stopped waiting");
		expect(view.textContent).toContain("stopped waiting, unresolved");
		// The identical change is still blocked.
		await click(button(view, "Remove user:viewer"));
		await click(
			button(view.querySelector("dialog[aria-modal=true]") as HTMLElement, "Remove user:viewer"),
		);
		expect((view.querySelector("[role=alert]") as HTMLElement).textContent).toContain("abandoned");
		expect(client.sent).toHaveLength(1);
	});
});

describe("InviteMember", () => {
	test("the token reaches only the callback; the copy link is one-time and confirmed", async () => {
		const tokens: string[] = [];
		const copied: string[] = [];
		const view = await render(
			provider(ownerClient(), <InviteMember resource={project} roles={roles} />, {
				now: () => Date.parse("2025-01-01T00:00:00Z"),
				onInvitationIssued: ({ token }) => {
					tokens.push(token);
					return { copyLink: () => void copied.push(`https://app.test/join#${token}`) };
				},
			}),
		);
		const email = labelled(view, "Email address") as HTMLInputElement;
		await type(email, "new@example.test");
		await click(button(view, "Send invitation"));
		expect(tokens).toHaveLength(1);
		expect(status(view)).toBe("Invitation created.");
		await click(button(view, "Copy invitation link"));
		expect(copied).toHaveLength(1);
		expect(status(view)).toBe("Invitation link copied. It cannot be shown again.");
		expect(
			[...view.querySelectorAll("button")].some((b) => b.textContent === "Copy invitation link"),
		).toBe(false);
		expect(document.body.innerHTML.includes(tokens[0] as string)).toBe(false);
	});

	test("a missing recipient is a focused alert and nothing is sent", async () => {
		const client = ownerClient();
		const view = await render(
			provider(client, <InviteMember resource={project} roles={roles} />, {
				onInvitationIssued: () => undefined,
			}),
		);
		await click(button(view, "Send invitation"));
		const alert = view.querySelector("[role=alert][tabindex='-1']") as HTMLElement;
		expect(alert.textContent).toBe("Choose a person or enter an email address.");
		expect(document.activeElement).toBe(alert);
		expect(client.sent).toHaveLength(0);
	});

	test("an access end that does not parse is refused, never sent as access that never ends", async () => {
		const client = ownerClient();
		const view = await render(
			provider(client, <InviteMember resource={project} roles={roles} />, {
				onInvitationIssued: () => undefined,
			}),
		);
		await type(labelled(view, "Email address") as HTMLInputElement, "new@example.test");
		const end = labelled(view, "Access ends (optional)") as HTMLInputElement;
		// A browser without a native date control hands over whatever was typed.
		end.type = "text";
		await type(end, "next tuesday");
		await click(button(view, "Send invitation"));
		const alert = view.querySelector("[role=alert][tabindex='-1']") as HTMLElement;
		expect(alert.textContent).toBe("Enter a valid access end, or leave it empty.");
		expect(client.sent).toHaveLength(0);
	});

	test("a refused resubmit keeps the link that is still waiting to be copied", async () => {
		const view = await render(
			provider(ownerClient(), <InviteMember resource={project} roles={roles} />, {
				now: () => Date.parse("2025-01-01T00:00:00Z"),
				onInvitationIssued: () => ({ copyLink: () => undefined }),
			}),
		);
		await type(labelled(view, "Email address") as HTMLInputElement, "new@example.test");
		await click(button(view, "Send invitation"));
		expect(button(view, "Copy invitation link")).toBeDefined();
		// The form is empty again: this second press is refused locally and replaces nothing.
		await click(button(view, "Send invitation"));
		expect(button(view, "Copy invitation link")).toBeDefined();
	});

	test("the role sent is always one the select still offers", async () => {
		const client = ownerClient();
		const form = (offered: typeof roles) =>
			provider(client, <InviteMember resource={project} roles={offered} />, {
				onInvitationIssued: () => undefined,
			});
		const view = await render(form(roles));
		const first = roles[0];
		const last = roles[roles.length - 1];
		if (first === undefined || last === undefined || first.value === last.value)
			throw new Error("the fixture needs two roles");
		// The first role is chosen by default; then it stops being offered.
		await act(async () => root?.render(form([last])));
		await settle();
		await type(labelled(view, "Email address") as HTMLInputElement, "new@example.test");
		await click(button(view, "Send invitation"));
		expect(client.sent[0]).toMatchObject({ kind: "issueInvitation", role: last.value });
	});
});

describe("OwnershipTransfer and AuditLog", () => {
	test("transfer uses the directory callback and a confirmation dialog", async () => {
		const client = ownerClient();
		const searches: string[] = [];
		const view = await render(
			provider(client, <OwnershipTransfer resource={project} formerOwnerRoles={roles} />, {
				searchDirectory: async (query) => {
					searches.push(query);
					return [{ subject: { type: "user", id: "editor" }, label: "Edith Editor" }];
				},
			}),
		);
		await click(button(view, "Search"));
		expect(searches).toEqual([""]);
		// Each choice's id is selector-safe, so its label resolves for CSS/IDREF tools (axe).
		for (const radio of view.querySelectorAll<HTMLInputElement>("input[type=radio]")) {
			expect([...radio.id].filter((char) => char.charCodeAt(0) <= 0x20)).toEqual([]);
			expect(view.querySelector(`label[for="${radio.id}"]`)?.textContent).toBe("Edith Editor");
		}
		await click(labelled(view, "Edith Editor"));
		await click(button(view, "Transfer ownership"));
		const dialog = view.querySelector("dialog[aria-modal=true]") as HTMLElement;
		expect(dialog).not.toBeNull();
		await click(button(dialog, "Transfer ownership"));
		expect(client.sent).toHaveLength(1);
		expect(client.sent[0]).toMatchObject({
			kind: "transferOwnership",
			to: { type: "user", id: "editor" },
		});
		expect(status(view)).toBe("Ownership transferred.");
	});

	test("audit log lists events with times", async () => {
		const client = ownerClient();
		const view = await render(
			provider(
				client,
				<>
					<MembersList resource={project} roles={roles} />
					<AuditLog resource={project} />
				</>,
			),
		);
		await click(button(view, "Remove user:viewer"));
		await click(
			button(view.querySelector("dialog[aria-modal=true]") as HTMLElement, "Remove user:viewer"),
		);
		await act(async () =>
			root?.render(provider(client, <AuditLog resource={project} pageSize={5} />)),
		);
		await settle();
		const audit = view.querySelector("[data-rolebook-audit]") as HTMLElement;
		expect(audit.getAttribute("aria-labelledby")).toBeTruthy();
		expect(audit.querySelector("time")?.getAttribute("datetime")).toMatch(/^\d{4}-/);
	});
});
