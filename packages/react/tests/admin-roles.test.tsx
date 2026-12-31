import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { act, type ReactNode, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
	type AdminMessages,
	CustomRoleEditor,
	type CustomRoleOperatorTransport,
	type CustomRoleSetEntry,
	type CustomRoleTemplate,
	DEFAULT_ADMIN_MESSAGES,
} from "../src/admin.js";
import {
	alertText,
	button,
	buttons,
	cleanup,
	click,
	deferred,
	labelled,
	render,
	rerender,
	setValue,
	settle,
	status,
	unmount,
} from "./admin-helpers.js";
import { fallbackShown, suspendable } from "./suspense.js";

afterEach(cleanup);

const templates: CustomRoleTemplate[] = [
	{
		resourceType: "project",
		role: "editor",
		label: "Editor",
		permissions: ["project:read", "project:write", "project:comment"],
	},
	{ resourceType: "project", role: "viewer", permissions: ["project:read", "project:comment"] },
	{ resourceType: "folder", role: "viewer", permissions: ["folder:list"] },
];

const existing: CustomRoleSetEntry = {
	resourceType: "project",
	name: "custom:reviewer",
	template: "editor",
	rules: [{ effect: "allow", permission: "project:read" }],
};
const other: CustomRoleSetEntry = {
	resourceType: "folder",
	name: "custom:lister",
	template: "viewer",
	rules: [{ effect: "allow", permission: "folder:list" }],
};

const previewed = (changes: unknown[], extra: Record<string, unknown> = {}) => ({
	ok: true,
	code: "PREVIEWED",
	tenantId: "t1",
	revision: "rev_9",
	generation: "gen_4",
	changes,
	...extra,
});
const change = (overrides: Record<string, unknown> = {}) => ({
	resourceType: "project",
	name: "custom:auditor",
	before: "absent",
	after: "available",
	permissions: { gained: ["project:read"], lost: [] },
	...overrides,
});
const counted = (rows: unknown[], extra: Record<string, unknown> = {}) => ({
	ok: true,
	code: "COUNTED",
	tenantId: "t1",
	usage: rows,
	...extra,
});
const row = (overrides: Record<string, unknown> = {}) => ({
	resourceType: "project",
	label: "custom:auditor",
	memberships: 3,
	invitations: 1,
	...overrides,
});

interface Recorder extends CustomRoleOperatorTransport {
	readonly previews: unknown[];
	readonly usages: unknown[];
	readonly saves: unknown[];
}

function operator(
	options: {
		preview?: unknown[];
		usage?: unknown[];
		save?: unknown[];
	} = {},
): Recorder {
	const previews: unknown[] = [];
	const usages: unknown[] = [];
	const saves: unknown[] = [];
	const next = async (list: unknown[] | undefined, fallback: unknown) => {
		const answer = list === undefined ? fallback : list.length > 1 ? list.shift() : list[0];
		if (answer instanceof Error) throw answer;
		return answer as never;
	};
	return {
		previews,
		usages,
		saves,
		preview: (input) => {
			previews.push(structuredClone(input));
			return next(options.preview, previewed([change()]));
		},
		usage: (input) => {
			usages.push(structuredClone(input));
			return next(options.usage, counted([row()]));
		},
		save: (input) => {
			saves.push(structuredClone(input));
			return next(options.save, { ok: true, code: "SET", revision: "rev_10" });
		},
	};
}

const saveButton = (view: HTMLElement) => button(view, "Save roles");
const blockers = (view: HTMLElement) =>
	[...view.querySelectorAll("[data-rolebook-save-blockers] li")].map((node) => node.textContent);

async function newRole(view: HTMLElement, slug = "auditor"): Promise<void> {
	await setValue(labelled(view, "Role name") as HTMLInputElement, slug);
	await click(labelled(view, "project:read"));
}

describe("CustomRoleEditor", () => {
	test("operator-only labelled form, template-bounded permissions, save refused until previewed", async () => {
		const transport = operator();
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[other]}
				templates={templates}
			/>,
		);
		const section = view.querySelector("section") as HTMLElement;
		expect(section.getAttribute("aria-labelledby")).toBeTruthy();
		expect(view.textContent).toContain("Operator console only.");
		expect((labelled(view, "Resource type") as HTMLSelectElement).value).toBe("project");
		expect((labelled(view, "Template role") as HTMLSelectElement).value).toBe("editor");
		expect(
			[...(labelled(view, "Template role") as HTMLSelectElement).options].map((o) => o.text),
		).toEqual(["Editor", "viewer"]);
		expect(view.querySelector("legend")?.textContent).toBe("Permissions (bounded by the template)");
		expect([...view.querySelectorAll("fieldset label")].map((node) => node.textContent)).toEqual([
			"project:read",
			"project:write",
			"project:comment",
		]);
		const name = labelled(view, "Role name") as HTMLInputElement;
		expect(name.getAttribute("aria-describedby")).toBeTruthy();
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		expect(blockers(view)).toEqual(["Enter a valid role name."]);
		// Preview is refused while the name is invalid; nothing is sent.
		await click(button(view, "Preview changes"));
		expect(transport.previews).toHaveLength(0);
		await setValue(name, "Bad Name");
		expect(name.getAttribute("aria-invalid")).toBe("true");

		await newRole(view);
		expect(name.getAttribute("aria-invalid")).toBeNull();
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		await click(saveButton(view));
		expect(transport.saves).toHaveLength(0);
		expect(saveButton(view).getAttribute("aria-describedby")).toBe(
			view.querySelector("[data-rolebook-save-blockers]")?.id ?? "",
		);
	});

	test("preview and usage show the blast radius, then save sends the previewed set and revision", async () => {
		const transport = operator({
			preview: [
				previewed([
					change({ permissions: { gained: ["project:read"], lost: [] } }),
					change({
						resourceType: "folder",
						name: "custom:lister",
						before: "available",
						after: "available",
						permissions: { gained: [], lost: ["folder:list"] },
					}),
				]),
			],
			usage: [
				counted([
					row(),
					row({ resourceType: "folder", label: "custom:lister", memberships: 12, invitations: 0 }),
				]),
			],
		});
		const saved: unknown[] = [];
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[other]}
				templates={templates}
				onSaved={(result) => saved.push(result)}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		const desired = [
			other,
			{
				resourceType: "project",
				name: "custom:auditor",
				template: "editor",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		];
		expect(transport.previews).toEqual([{ tenantId: "t1", roles: desired }]);
		expect(transport.usages).toEqual([
			{
				tenantId: "t1",
				roles: [
					{ resourceType: "project", label: "custom:auditor" },
					{ resourceType: "folder", label: "custom:lister" },
				],
			},
		]);
		const blast = view.querySelector("[data-rolebook-blast-radius]") as HTMLElement;
		expect(blast.querySelector("h3")?.textContent).toBe("What saving would change");
		const rows = [...blast.querySelectorAll("tbody tr")].map((tr) =>
			[...tr.children].map((cell) => cell.textContent),
		);
		expect(rows).toEqual([
			["project custom:auditor", "absent", "available", "project:read", "—", "3", "1"],
			["folder custom:lister", "available", "available", "—", "folder:list", "12", "0"],
		]);
		expect(status(view)).toBe("Ready to save 2 change(s).");
		expect(blockers(view)).toEqual([]);
		expect(saveButton(view).getAttribute("aria-disabled")).toBeNull();
		await click(saveButton(view));
		expect(transport.saves).toEqual([
			{ tenantId: "t1", roles: desired, expectedRevision: "rev_9", expectedGeneration: "gen_4" },
		]);
		expect(saved).toEqual([{ ok: true, code: "SET", revision: "rev_10" }]);
		expect(status(view)).toBe("Saved. Roles revision rev_10.");
		// A new save needs a new preview.
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
	});

	test("any draft change invalidates the preview; a preview answered for an old draft is dropped", async () => {
		const held = deferred<unknown>();
		const answers: Promise<unknown>[] = [Promise.resolve(previewed([change()])), held.promise];
		const transport: CustomRoleOperatorTransport = {
			preview: () => answers.shift() as never,
			usage: async () => counted([row()]) as never,
			save: async () => ({ ok: true, code: "SET", revision: "r" }),
		};
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(blockers(view)).toEqual([]);
		await click(labelled(view, "project:write"));
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
		await click(button(view, "Preview changes"));
		expect(button(view, "Previewing…").getAttribute("aria-disabled")).toBe("true");
		expect(view.querySelector("form")?.getAttribute("aria-busy")).toBe("true");
		await click(button(view, "Previewing…"));
		await click(labelled(view, "project:comment"));
		held.resolve(previewed([change()]));
		await click(view);
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		await click(saveButton(view));

		// Unchecking a permission and new roles or tenant from props invalidate it too.
		const fresh = operator();
		const page = await render(
			<CustomRoleEditor operatorTransport={fresh} tenantId="t1" roles={[]} templates={templates} />,
		);
		await newRole(page);
		await click(button(page, "Preview changes"));
		expect(blockers(page)).toEqual([]);
		await rerender(
			<CustomRoleEditor
				operatorTransport={fresh}
				tenantId="t1"
				roles={[other]}
				templates={templates}
			/>,
		);
		expect(blockers(page)).toEqual(["Preview the current draft before saving."]);
		// The earlier props come back; the earlier preview does not.
		await rerender(
			<CustomRoleEditor operatorTransport={fresh} tenantId="t1" roles={[]} templates={templates} />,
		);
		expect(blockers(page)).toEqual(["Preview the current draft before saving."]);
		await click(button(page, "Preview changes"));
		expect(blockers(page)).toEqual([]);
		await click(labelled(page, "project:read"));
		expect(blockers(page)).toEqual(["Preview the current draft before saving."]);
	});

	test("changing template keeps only its permissions; changing type resets the template", async () => {
		const view = await render(
			<CustomRoleEditor
				operatorTransport={operator()}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await click(labelled(view, "project:read"));
		await click(labelled(view, "project:write"));
		await setValue(labelled(view, "Template role") as HTMLSelectElement, "viewer");
		expect([...view.querySelectorAll("fieldset label")].map((node) => node.textContent)).toEqual([
			"project:read",
			"project:comment",
		]);
		expect((labelled(view, "project:read") as HTMLInputElement).checked).toBe(true);
		await setValue(labelled(view, "Resource type") as HTMLSelectElement, "folder");
		expect((labelled(view, "Template role") as HTMLSelectElement).value).toBe("viewer");
		expect([...view.querySelectorAll("fieldset label")].map((node) => node.textContent)).toEqual([
			"folder:list",
		]);
		expect((labelled(view, "folder:list") as HTMLInputElement).checked).toBe(false);
		await setValue(labelled(view, "Resource type") as HTMLSelectElement, "nothing");
		expect(view.querySelectorAll("fieldset label")).toHaveLength(0);
	});

	test("a new role may not reuse an existing name", async () => {
		const transport = operator();
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[existing]}
				templates={templates}
			/>,
		);
		await newRole(view, "reviewer");
		expect(blockers(view)).toEqual([
			"A role with this name already exists. Edit that role instead.",
		]);
		await click(button(view, "Preview changes"));
		expect(transport.previews).toHaveLength(0);
	});

	test("editing keeps the name and type fixed; removal accepts only that role's retirement", async () => {
		const transport = operator({
			preview: [
				previewed([
					change({
						name: "custom:reviewer",
						before: "available",
						after: "available",
						permissions: { gained: ["project:write"], lost: [] },
					}),
				]),
				previewed([
					change({
						name: "custom:reviewer",
						before: "available",
						after: "retired",
						permissions: { gained: [], lost: ["project:read"] },
					}),
				]),
			],
			usage: [counted([row({ label: "custom:reviewer" })])],
		});
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[existing, other]}
				templates={templates}
				editing={{ resourceType: "project", name: "custom:reviewer" }}
			/>,
		);
		const name = labelled(view, "Role name") as HTMLInputElement;
		expect(name.value).toBe("reviewer");
		expect(name.readOnly).toBe(true);
		expect((labelled(view, "Resource type") as HTMLSelectElement).disabled).toBe(true);
		expect((labelled(view, "project:read") as HTMLInputElement).checked).toBe(true);
		await click(labelled(view, "project:write"));
		await click(button(view, "Preview changes"));
		expect(transport.previews).toEqual([
			{
				tenantId: "t1",
				roles: [
					other,
					{
						...existing,
						rules: [
							{ effect: "allow", permission: "project:read" },
							{ effect: "allow", permission: "project:write" },
						],
					},
				],
			},
		]);
		expect(blockers(view)).toEqual([]);

		await click(labelled(view, "Remove this role"));
		expect(view.querySelector("fieldset")?.disabled).toBe(true);
		await click(button(view, "Preview changes"));
		expect(transport.previews[1]).toEqual({ tenantId: "t1", roles: [other] });
		expect(blockers(view)).toEqual([]);
		expect(view.querySelector("[data-after=retired]")).not.toBeNull();
	});

	test("blocking changes: any other end state, or a retirement this draft did not ask for", async () => {
		for (const [after, extra] of [
			["invalid", {}],
			["template_missing", {}],
			["exceeds_template", {}],
			["absent", {}],
			["retired", {}],
			["retired", { name: "custom:lister", resourceType: "folder" }],
		] as const) {
			const transport = operator({
				preview: [previewed([change({ after, ...extra })])],
				usage: [
					counted([
						row(
							extra.name === undefined
								? {}
								: { label: extra.name, resourceType: extra.resourceType },
						),
					]),
				],
			});
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[other]}
					templates={templates}
				/>,
			);
			await newRole(view);
			await click(button(view, "Preview changes"));
			const reasons = blockers(view);
			expect(reasons).toHaveLength(1);
			expect(reasons[0]).toContain("Saving is blocked.");
			expect(alertText(view)).toContain("Saving is blocked.");
			await click(saveButton(view));
			expect(transport.saves).toHaveLength(0);
		}
	});

	test("refused, unreadable and thrown previews or usage block saving", async () => {
		const cases: [Record<string, unknown[]>, string][] = [
			[
				{
					preview: [
						{
							ok: false,
							code: "CEILING_EXCEEDED",
							role: { resourceType: "project", name: "custom:auditor" },
							permissions: ["project:delete"],
						},
					],
				},
				"The preview was refused (CEILING_EXCEEDED). Fix the draft and preview again.",
			],
			[{ preview: [{ ok: false }] }, "The preview could not be read. Preview again."],
			[{ preview: [new Error("x")] }, "The preview could not be read. Preview again."],
			[{ preview: [null] }, "The preview could not be read. Preview again."],
			[
				{ preview: [previewed([change()], { tenantId: "t2" })] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change()], { code: "SET" })] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change()], { revision: "" })] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change()], { generation: 3 })] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change({ name: "reviewer" })])] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change({ after: "gone" })])] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change({ permissions: { gained: [1], lost: [] } })])] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change({ permissions: null })])] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed([change({ resourceType: "" })])] },
				"The preview could not be read. Preview again.",
			],
			[
				{ preview: [previewed("changes" as never)] },
				"The preview could not be read. Preview again.",
			],
			[{ preview: [previewed([])] }, "Saving would change nothing."],
			[
				{ usage: [{ ok: false, code: "USAGE_UNSUPPORTED" }] },
				"Who holds the roles could not be counted (USAGE_UNSUPPORTED).",
			],
			[{ usage: [{ ok: false }] }, "The preview could not be read. Preview again."],
			[{ usage: [new Error("x")] }, "The preview could not be read. Preview again."],
			[
				{ usage: [counted([row()], { tenantId: "t2" })] },
				"The preview could not be read. Preview again.",
			],
			[
				{ usage: [counted([row()], { code: "LISTED" })] },
				"The preview could not be read. Preview again.",
			],
			[{ usage: [counted([])] }, "The preview could not be read. Preview again."],
			[
				{ usage: [counted([row({ memberships: -1 })])] },
				"The preview could not be read. Preview again.",
			],
			[
				{ usage: [counted([row({ invitations: 1.5 })])] },
				"The preview could not be read. Preview again.",
			],
			[{ usage: [counted([row({ label: "" })])] }, "The preview could not be read. Preview again."],
			[
				{ usage: [counted([row({ resourceType: "folder" })])] },
				"The preview could not be read. Preview again.",
			],
		];
		for (const [options, reason] of cases) {
			const transport = operator(options);
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					templates={templates}
				/>,
			);
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(blockers(view)).toEqual([reason]);
			expect(alertText(view)).toContain(reason);
			await click(saveButton(view));
			expect(transport.saves).toHaveLength(0);
		}
		// An empty preview shows that nothing would change, and asks no usage.
		const nothing = operator({ preview: [previewed([])] });
		const view = await render(
			<CustomRoleEditor
				operatorTransport={nothing}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(view.querySelector("[data-rolebook-blast-radius]")?.textContent).toContain(
			"Saving would change nothing.",
		);
		expect(nothing.usages).toHaveLength(0);
	});

	test("the loaded revision and generation are sent as preview preconditions, or left out", async () => {
		const answer = previewed([change()]);
		for (const [props, sent] of [
			[{}, {}],
			[{ revision: "rev_9" }, { expectedRevision: "rev_9" }],
			[{ generation: "gen_4" }, { expectedGeneration: "gen_4" }],
			[
				{ revision: "rev_9", generation: "gen_4" },
				{ expectedRevision: "rev_9", expectedGeneration: "gen_4" },
			],
		] as const) {
			const transport = operator({ preview: [answer] });
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					templates={templates}
					{...props}
				/>,
			);
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(transport.previews).toHaveLength(1);
			const { tenantId, roles, ...preconditions } = transport.previews[0] as Record<
				string,
				unknown
			>;
			expect(tenantId).toBe("t1");
			expect(roles).toHaveLength(1);
			expect(preconditions).toEqual(sent);
			// `toEqual` ignores undefined values: an omitted prop must send no key at all.
			expect(Object.keys(preconditions)).toEqual(Object.keys(sent));
			expect(blockers(view)).toEqual([]);
			await click(saveButton(view));
			expect(transport.saves).toMatchObject([
				{ expectedRevision: "rev_9", expectedGeneration: "gen_4" },
			]);
		}
	});

	test("a preview conflict, answered or detected, blocks saving until the roles are reloaded", async () => {
		const refused = (code: string) => ({ ok: false, code });
		for (const [answer, code] of [
			[refused("REVISION_CONFLICT"), "REVISION_CONFLICT"],
			[refused("GENERATION_CONFLICT"), "GENERATION_CONFLICT"],
			// A server that ignored the preconditions answers for what is stored now.
			[previewed([change()], { revision: "rev_10" }), "REVISION_CONFLICT"],
			[previewed([change()], { generation: "gen_5" }), "GENERATION_CONFLICT"],
			[previewed([], { revision: "rev_10" }), "REVISION_CONFLICT"],
		] as const) {
			const transport = operator({ preview: [answer] });
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					revision="rev_9"
					generation="gen_4"
					templates={templates}
				/>,
			);
			await newRole(view);
			await click(button(view, "Preview changes"));
			const reason = `The roles or the policy changed after they were loaded (${code}). Reload the roles, then preview again.`;
			expect(blockers(view)).toEqual([reason]);
			expect(alertText(view)).toContain(reason);
			expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
			expect(transport.usages).toHaveLength(0);
			expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
			await click(saveButton(view));
			expect(transport.saves).toHaveLength(0);
		}
	});

	test("a new revision or generation prop invalidates a completed preview", async () => {
		const transport = operator();
		const editor = (revision: string, generation: string) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				revision={revision}
				generation={generation}
				templates={templates}
			/>
		);
		const view = await render(editor("rev_9", "gen_4"));
		await newRole(view);
		for (const [revision, generation] of [
			["rev_10", "gen_4"],
			["rev_9", "gen_5"],
		] as const) {
			await click(button(view, "Preview changes"));
			expect(blockers(view)).toEqual([]);
			expect(status(view)).toBe("Ready to save 1 change(s).");
			expect(view.querySelector("[data-rolebook-blast-radius]")).not.toBeNull();
			await rerender(editor(revision, generation));
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
			expect(status(view)).toBe("");
			expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
			await click(saveButton(view));
			expect(transport.saves).toHaveLength(0);
			await rerender(editor("rev_9", "gen_4"));
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		}
	});

	test("a draft edit, new roles or another tenant clears the ready announcement", async () => {
		const transport = operator();
		const editor = (tenantId: string, roles: readonly CustomRoleSetEntry[]) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId={tenantId}
				roles={roles}
				templates={templates}
			/>
		);
		const view = await render(editor("t1", []));
		for (const change of [
			() => rerender(editor("t2", [])),
			() => rerender(editor("t1", [other])),
			() => click(labelled(view, "project:write")),
		]) {
			await rerender(editor("t1", []));
			// Another tenant starts a new draft; the other changes keep this one.
			if ((labelled(view, "Role name") as HTMLInputElement).value === "") await newRole(view);
			await click(button(view, "Preview changes"));
			expect(status(view)).toBe("Ready to save 1 change(s).");
			await change();
			expect(status(view)).toBe("");
			expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		}
	});

	test("a revision or generation that changes during a preview drops its answer", async () => {
		for (const [revision, generation] of [
			["rev_10", "gen_4"],
			["rev_9", "gen_5"],
		] as const) {
			const held = deferred<unknown>();
			const transport = operator();
			const late: CustomRoleOperatorTransport = {
				...transport,
				preview: () => held.promise as never,
			};
			const editor = (props: { readonly revision: string; readonly generation: string }) => (
				<CustomRoleEditor
					operatorTransport={late}
					tenantId="t1"
					roles={[]}
					templates={templates}
					{...props}
				/>
			);
			const view = await render(editor({ revision: "rev_9", generation: "gen_4" }));
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(button(view, "Previewing…").getAttribute("aria-disabled")).toBe("true");
			await rerender(editor({ revision, generation }));
			held.resolve(previewed([change()]));
			await settle();
			expect(status(view)).toBe("");
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
			expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
			expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
			await click(saveButton(view));
			expect(transport.saves).toHaveLength(0);
		}
	});

	test("the saved announcement survives the reload onSaved triggers", async () => {
		const transport = operator();
		function Console() {
			const [loaded, setLoaded] = useState({
				roles: [existing] as readonly CustomRoleSetEntry[],
				revision: "rev_9",
				generation: "gen_4",
			});
			return (
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					templates={templates}
					editing={{ resourceType: "project", name: "custom:reviewer" }}
					{...loaded}
					onSaved={({ revision }) =>
						setLoaded({ roles: [other, existing], revision, generation: "gen_5" })
					}
				/>
			);
		}
		const view = await render(<Console />);
		await click(labelled(view, "project:write"));
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(transport.saves).toHaveLength(1);
		expect(status(view)).toBe("Saved. Roles revision rev_10.");
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		// The reloaded props did arrive: the next preview is sent with them.
		await click(button(view, "Preview changes"));
		expect(transport.previews[1]).toMatchObject({
			expectedRevision: "rev_10",
			expectedGeneration: "gen_5",
		});
	});

	test("a complete catalog written before the conflict messages still compiles and falls back", async () => {
		const {
			"roles.blocked.conflict": _blocked,
			"roles.saveConflict": _save,
			...earlier
		} = DEFAULT_ADMIN_MESSAGES;
		const catalog: AdminMessages = { ...earlier, "roles.save": "Rollen speichern" };
		const { "roles.save": _required, ...incomplete } = earlier;
		// @ts-expect-error Every earlier key stays required.
		const refused: AdminMessages = incomplete;
		expect(refused["roles.save"]).toBeUndefined();

		const conflict = { ok: false, code: "REVISION_CONFLICT" };
		const transport = operator({
			preview: [conflict, previewed([change()])],
			save: [conflict],
		});
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
				messages={catalog}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(alertText(view)).toBe(
			"The roles or the policy changed after they were loaded (REVISION_CONFLICT). Reload the roles, then preview again.",
		);
		await click(button(view, "Preview changes"));
		await click(button(view, "Rollen speichern"));
		expect(alertText(view)).toBe(
			"Not saved (REVISION_CONFLICT). Reload the roles, then preview again.",
		);
	});

	test("both conflict messages can be overridden", async () => {
		const conflict = { ok: false, code: "GENERATION_CONFLICT" };
		const transport = operator({
			preview: [conflict, previewed([change()])],
			save: [conflict],
		});
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
				messages={{
					"roles.blocked.conflict": "Vorschau veraltet: {code}",
					"roles.saveConflict": "Speichern veraltet: {code}",
				}}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(alertText(view)).toBe("Vorschau veraltet: GENERATION_CONFLICT");
		expect(blockers(view)).toEqual(["Vorschau veraltet: GENERATION_CONFLICT"]);
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(alertText(view)).toBe("Speichern veraltet: GENERATION_CONFLICT");
	});

	test("save refusals, unreadable and thrown answers are alerts and require a new preview", async () => {
		for (const [answer, text] of [
			[
				{ ok: false, code: "REVISION_CONFLICT" },
				"Not saved (REVISION_CONFLICT). Reload the roles, then preview again.",
			],
			[
				{ ok: false, code: "GENERATION_CONFLICT" },
				"Not saved (GENERATION_CONFLICT). Reload the roles, then preview again.",
			],
			[
				{ ok: false, code: "REVISION_EXHAUSTED" },
				"Not saved (REVISION_EXHAUSTED). Preview again before saving.",
			],
			[{ ok: true, code: "UNCHANGED" }, "The save outcome is unknown."],
			[{ ok: "yes" }, "The save outcome is unknown."],
			[{ ok: false }, "The save outcome is unknown."],
			[new Error("x"), "The save outcome is unknown."],
		] as const) {
			const transport = operator({ save: [answer] });
			const saved: unknown[] = [];
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					revision="rev_9"
					generation="gen_4"
					templates={templates}
					onSaved={(result) => saved.push(result)}
				/>,
			);
			await newRole(view);
			await click(button(view, "Preview changes"));
			await click(saveButton(view));
			expect(transport.saves).toMatchObject([
				{ expectedRevision: "rev_9", expectedGeneration: "gen_4" },
			]);
			expect(alertText(view)).toContain(text);
			expect(saved).toEqual([]);
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		}
		const unchanged = operator({ save: [{ ok: true, code: "UNCHANGED", revision: "rev_9" }] });
		const view = await render(
			<CustomRoleEditor
				operatorTransport={unchanged}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(status(view)).toBe("Saved. Roles revision rev_9.");
	});

	test("saving is one at a time; answers after unmount are dropped", async () => {
		const held = deferred<unknown>();
		const transport = operator();
		const saving: CustomRoleOperatorTransport = {
			...transport,
			save: (input) => {
				transport.saves.push(input);
				return held.promise as never;
			},
		};
		const saved: unknown[] = [];
		const view = await render(
			<CustomRoleEditor
				operatorTransport={saving}
				tenantId="t1"
				roles={[]}
				templates={templates}
				onSaved={(result) => saved.push(result)}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(button(view, "Saving…").getAttribute("aria-disabled")).toBe("true");
		await click(button(view, "Saving…"));
		expect(transport.saves).toHaveLength(1);
		await unmount();
		held.resolve({ ok: true, code: "SET", revision: "r" });
		await settle();
		expect(saved).toEqual([]);

		const late = deferred<unknown>();
		const previewing: CustomRoleOperatorTransport = {
			...operator(),
			preview: () => late.promise as never,
		};
		const page = await render(
			<CustomRoleEditor
				operatorTransport={previewing}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(page);
		await click(button(page, "Preview changes"));
		await unmount();
		late.resolve(previewed([change()]));
		await late.promise;
	});

	test("unrepresentable, missing and template-less roles are not editable", async () => {
		const transport = operator();
		for (const rules of [
			[{ effect: "deny", permission: "project:read" }],
			[{ effect: "allow", permission: "project:read", where: { all: [] } }],
			[{ effect: "allow", permission: "project:read", fields: ["title"] }],
			[{ effect: "allow", permission: "project:delete" }],
		] as const) {
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[{ ...existing, rules }]}
					templates={templates}
					editing={{ resourceType: "project", name: "custom:reviewer" }}
				/>,
			);
			expect(view.textContent).toContain("This role has rules this editor cannot show");
			expect(view.querySelector("form")).toBeNull();
		}
		const unknownTemplate = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[{ ...existing, template: "owner" }]}
				templates={templates}
				editing={{ resourceType: "project", name: "custom:reviewer" }}
			/>,
		);
		expect(unknownTemplate.querySelector("form")).toBeNull();
		const missing = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
				editing={{ resourceType: "project", name: "custom:reviewer" }}
			/>,
		);
		expect(alertText(missing)).toContain("not in the supplied role set");
		const none = await render(
			<CustomRoleEditor operatorTransport={transport} tenantId="t1" roles={[]} templates={[]} />,
		);
		expect(none.textContent).toContain("No template roles were supplied");
		expect(none.querySelector("form")).toBeNull();
		expect(transport.previews).toHaveLength(0);
		// A form submit (Enter in the name field) sends nothing.
		const form = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(form);
		form
			.querySelector("form")
			?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		expect(transport.previews).toHaveLength(0);
		expect(transport.saves).toHaveLength(0);
	});

	test("sync throws and non-promise answers from the operator transport never wedge the editor", async () => {
		const boom = () => {
			throw new Error("sync");
		};
		for (const [override, reason] of [
			[{ preview: boom }, "The preview could not be read. Preview again."],
			[{ usage: boom }, "The preview could not be read. Preview again."],
		] as const) {
			const transport = { ...operator(), ...override };
			const view = await render(
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					templates={templates}
				/>,
			);
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(blockers(view)).toEqual([reason]);
			expect(button(view, "Preview changes").getAttribute("aria-disabled")).toBeNull();
		}
		const syncSave = { ...operator(), save: boom };
		const view = await render(
			<CustomRoleEditor
				operatorTransport={syncSave}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(alertText(view)).toContain("The save outcome is unknown.");
		expect(buttons(view, "Saving…")).toHaveLength(0);
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);

		const saved: unknown[] = [];
		const plain: CustomRoleOperatorTransport = {
			preview: (() => previewed([change()])) as never,
			usage: (() => counted([row()])) as never,
			save: (() => ({ ok: true, code: "SET", revision: "rev_10" })) as never,
		};
		const page = await render(
			<CustomRoleEditor
				operatorTransport={plain}
				tenantId="t1"
				roles={[]}
				templates={templates}
				onSaved={(result) => saved.push(result)}
			/>,
		);
		await newRole(page);
		await click(button(page, "Preview changes"));
		expect(blockers(page)).toEqual([]);
		await click(saveButton(page));
		expect(saved).toEqual([{ ok: true, code: "SET", revision: "rev_10" }]);
	});

	test("a preview answered after the draft changed never announces ready to save", async () => {
		const held = deferred<unknown>();
		const transport: CustomRoleOperatorTransport = {
			...operator(),
			preview: () => held.promise as never,
		};
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(labelled(view, "project:write"));
		held.resolve(previewed([change()]));
		await click(view);
		expect(status(view)).toBe("");
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
	});

	test("reloading the edited role without a revision prop invalidates the preview", async () => {
		const transport = operator({
			preview: [
				previewed([
					change({
						name: "custom:reviewer",
						before: "available",
						after: "available",
						permissions: { gained: ["project:write"], lost: [] },
					}),
				]),
			],
			usage: [counted([row({ label: "custom:reviewer" })])],
		});
		const editor = (roles: readonly CustomRoleSetEntry[]) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={roles}
				editing={{ resourceType: "project", name: "custom:reviewer" }}
				templates={templates}
			/>
		);
		const view = await render(editor([existing]));
		await click(labelled(view, "project:write"));
		await click(button(view, "Preview changes"));
		expect(blockers(view)).toEqual([]);
		expect(status(view)).toBe("Ready to save 1 change(s).");
		expect(view.querySelector("[data-rolebook-blast-radius]")).not.toBeNull();
		const reloaded: CustomRoleSetEntry = {
			...existing,
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
			],
		};
		await rerender(editor([reloaded]));
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(status(view)).toBe("");
		expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		await click(saveButton(view));
		expect(transport.saves).toHaveLength(0);
	});

	test("reloading a colliding role while creating clears readiness and blocks saving", async () => {
		const transport = operator();
		const editor = (roles: readonly CustomRoleSetEntry[]) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={roles}
				templates={templates}
			/>
		);
		const view = await render(editor([]));
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(blockers(view)).toEqual([]);
		expect(status(view)).toBe("Ready to save 1 change(s).");
		expect(view.querySelector("[data-rolebook-blast-radius]")).not.toBeNull();
		const colliding: CustomRoleSetEntry = {
			resourceType: "project",
			name: "custom:auditor",
			template: "editor",
			rules: [{ effect: "allow", permission: "project:read" }],
		};
		await rerender(editor([colliding]));
		expect(blockers(view)).toEqual([
			"A role with this name already exists. Edit that role instead.",
		]);
		expect(status(view)).toBe("");
		expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		await click(saveButton(view));
		expect(transport.saves).toHaveLength(0);
	});

	test("re-previewing clears the ready announcement while pending, and a mid-flight edit drops its answer", async () => {
		const held = deferred<unknown>();
		let call = 0;
		const base = operator();
		const transport: CustomRoleOperatorTransport = {
			...base,
			preview: (input) => {
				call += 1;
				if (call === 1) return base.preview(input);
				return held.promise as never;
			},
		};
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(status(view)).toBe("Ready to save 1 change(s).");
		await click(button(view, "Preview changes"));
		expect(button(view, "Previewing…").getAttribute("aria-disabled")).toBe("true");
		expect(status(view)).toBe("");
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		await click(labelled(view, "project:write"));
		expect(status(view)).toBe("");
		held.resolve(previewed([change()]));
		await settle();
		expect(status(view)).toBe("");
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		await click(saveButton(view));
		expect(base.saves).toHaveLength(0);
	});

	test("undoing an edit does not bring the earlier preview back", async () => {
		const transport = operator();
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(blockers(view)).toEqual([]);
		await click(labelled(view, "project:write"));
		await click(labelled(view, "project:write"));
		expect((labelled(view, "project:write") as HTMLInputElement).checked).toBe(false);
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(status(view)).toBe("");
		expect(view.querySelector("[data-rolebook-blast-radius]")).toBeNull();
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		await click(saveButton(view));
		expect(transport.saves).toHaveLength(0);
		await click(button(view, "Preview changes"));
		expect(transport.previews).toHaveLength(2);
		expect(blockers(view)).toEqual([]);
		expect(saveButton(view).getAttribute("aria-disabled")).toBeNull();
	});

	test("a preview superseded by an edit cannot enable Save, even when the edit is undone", async () => {
		const held = deferred<unknown>();
		const transport: CustomRoleOperatorTransport = {
			...operator(),
			preview: () => held.promise as never,
		};
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(labelled(view, "project:write"));
		await click(labelled(view, "project:write"));
		// The draft equals the one being previewed again; its answer is still dropped.
		held.resolve(previewed([change()]));
		await settle();
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(status(view)).toBe("");
		expect(button(view, "Preview changes").getAttribute("aria-disabled")).toBeNull();
	});

	test("no preview starts while saving, also not before the save is rendered", async () => {
		const held = deferred<unknown>();
		const base = operator();
		const transport: CustomRoleOperatorTransport = {
			...base,
			save: (input) => {
				base.saves.push(input);
				return held.promise as never;
			},
		};
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		expect(base.previews).toHaveLength(1);
		// One batch: React renders `saving` only after all three clicks.
		const [saveNow, previewNow] = [saveButton(view), button(view, "Preview changes")];
		await act(async () => {
			saveNow.click();
			previewNow.click();
			saveNow.click();
		});
		await settle();
		expect(base.saves).toHaveLength(1);
		expect(button(view, "Preview changes").getAttribute("aria-disabled")).toBe("true");
		await click(button(view, "Preview changes"));
		expect(base.previews).toHaveLength(1);
		held.resolve({ ok: true, code: "SET", revision: "rev_10" });
		await settle();
		expect(status(view)).toBe("Saved. Roles revision rev_10.");
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		expect(button(view, "Preview changes").getAttribute("aria-disabled")).toBeNull();
		await click(button(view, "Preview changes"));
		expect(base.previews).toHaveLength(2);
	});

	test("a preview still running when a save starts cannot enable Save after it", async () => {
		const [preview, save] = [deferred<unknown>(), deferred<unknown>()];
		const base = operator();
		const transport: CustomRoleOperatorTransport = {
			...base,
			preview: (input) =>
				base.previews.length === 0 ? base.preview(input) : (preview.promise as never),
			save: (input) => {
				base.saves.push(input);
				return save.promise as never;
			},
		};
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[]}
				templates={templates}
			/>,
		);
		await newRole(view);
		await click(button(view, "Preview changes"));
		const [previewNow, saveNow] = [button(view, "Preview changes"), saveButton(view)];
		// One batch: Save still sees the completed preview.
		await act(async () => {
			previewNow.click();
			saveNow.click();
		});
		expect(base.saves).toHaveLength(1);
		save.resolve({ ok: true, code: "SET", revision: "rev_10" });
		await settle();
		preview.resolve(previewed([change()]));
		await settle();
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		expect(status(view)).toBe("Saved. Roles revision rev_10.");
		expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
	});

	test("another tenant with a role of the same name starts from its own role", async () => {
		const held = deferred<unknown>();
		const base = operator({
			preview: [previewed([change({ name: "custom:reviewer", after: "retired" })])],
			usage: [counted([row({ label: "custom:reviewer" })])],
		});
		const transport: CustomRoleOperatorTransport = {
			...base,
			save: (input) => {
				base.saves.push(input);
				return held.promise as never;
			},
		};
		const saved: string[] = [];
		const editor = (tenantId: string, role: CustomRoleSetEntry) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId={tenantId}
				roles={[role]}
				templates={templates}
				editing={{ resourceType: "project", name: "custom:reviewer" }}
				onSaved={() => saved.push(tenantId)}
			/>
		);
		const theirs: CustomRoleSetEntry = {
			...existing,
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:comment" }],
		};
		const view = await render(editor("t1", existing));
		await click(labelled(view, "Remove this role"));
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(base.saves).toMatchObject([{ tenantId: "t1", roles: [] }]);
		await rerender(editor("t2", theirs));
		const unchanged = () => {
			expect((labelled(view, "Remove this role") as HTMLInputElement).checked).toBe(false);
			expect((labelled(view, "Template role") as HTMLSelectElement).value).toBe("viewer");
			expect((labelled(view, "project:read") as HTMLInputElement).checked).toBe(false);
			expect((labelled(view, "project:comment") as HTMLInputElement).checked).toBe(true);
			expect(buttons(view, "Saving…")).toHaveLength(0);
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
			expect(status(view)).toBe("");
		};
		unchanged();
		held.resolve({ ok: true, code: "SET", revision: "rev_10" });
		await settle();
		unchanged();
		expect(saved).toEqual([]);
	});

	test("returning to a tenant does not report the save it was left with", async () => {
		const held = deferred<unknown>();
		const base = operator();
		const transport: CustomRoleOperatorTransport = {
			...base,
			save: (input) =>
				base.saves.length === 0
					? (base.saves.push(input), held.promise as never)
					: base.save(input),
		};
		const saved: string[] = [];
		const editor = (tenantId: string, visit: string) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId={tenantId}
				roles={[]}
				templates={templates}
				onSaved={() => saved.push(visit)}
			/>
		);
		const view = await render(editor("t1", "first"));
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(base.saves).toHaveLength(1);
		await rerender(editor("t2", "second"));
		await rerender(editor("t1", "third"));
		held.resolve({ ok: true, code: "SET", revision: "rev_10" });
		await settle();
		expect(saved).toEqual([]);
		expect(status(view)).toBe("");
		// A save of this visit is reported.
		await newRole(view);
		await click(button(view, "Preview changes"));
		await click(saveButton(view));
		expect(saved).toEqual(["third"]);
	});

	for (const next of ["tenant", "role"] as const) {
		test(`a save left behind by a remount for another ${next} is not reported`, async () => {
			const held = deferred<unknown>();
			const base = operator({
				preview: [previewed([change({ name: "custom:reviewer" })])],
				usage: [counted([row({ label: "custom:reviewer" })])],
			});
			const transport: CustomRoleOperatorTransport = {
				...base,
				save: (input) => {
					base.saves.push(input);
					return held.promise as never;
				},
			};
			const saved: string[] = [];
			const second = { ...existing, name: "custom:second" } as const;
			const editor = (tenantId: string, name: "custom:reviewer" | "custom:second") => (
				<CustomRoleEditor
					key={tenantId}
					operatorTransport={transport}
					tenantId={tenantId}
					roles={[existing, second]}
					templates={templates}
					editing={{ resourceType: "project", name }}
					onSaved={() => saved.push(`${tenantId} ${name}`)}
				/>
			);
			const view = await render(editor("t1", "custom:reviewer"));
			await click(labelled(view, "project:write"));
			await click(button(view, "Preview changes"));
			await click(saveButton(view));
			expect(base.saves).toHaveLength(1);
			await rerender(
				next === "tenant" ? editor("t2", "custom:reviewer") : editor("t1", "custom:second"),
			);
			// Back again: the save belongs to the form that was left, not to this one.
			await rerender(editor("t1", "custom:reviewer"));
			held.resolve({ ok: true, code: "SET", revision: "rev_10" });
			await settle();
			expect(saved).toEqual([]);
			expect(status(view)).toBe("");
		});
	}

	/** An editor of one of two roles, whose save the test answers. */
	function heldSave() {
		const held = deferred<unknown>();
		const base = operator({
			preview: [previewed([change({ name: "custom:reviewer", after: "retired" })])],
			usage: [counted([row({ label: "custom:reviewer" })])],
		});
		const transport: CustomRoleOperatorTransport = {
			...base,
			save: (input) => {
				base.saves.push(input);
				return held.promise as never;
			},
		};
		const saved: unknown[] = [];
		const second = { ...existing, name: "custom:second" } as const;
		const editor = (
			name: "custom:reviewer" | "custom:second" = "custom:reviewer",
			roles: readonly CustomRoleSetEntry[] = [existing, second],
			revision = "rev_9",
		) => (
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={roles}
				revision={revision}
				templates={templates}
				editing={{ resourceType: "project", name }}
				onSaved={(result) => saved.push(result)}
			/>
		);
		const answer = () => held.resolve({ ok: true, code: "SET", revision: "rev_10" });
		/** Remove the role, up to a save the server has not answered. */
		const start = async (view: HTMLElement) => {
			await click(labelled(view, "Remove this role"));
			await click(button(view, "Preview changes"));
			await click(saveButton(view));
			expect(base.saves).toHaveLength(1);
		};
		return { editor, second, saved, answer, start };
	}

	test("a save answered right after another role is shown, before effects run, is not reported", async () => {
		const { editor, saved, answer, start } = heldSave();
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		let show: ((name: "custom:second") => void) | undefined;
		const order: string[] = [];
		function Console() {
			const [name, setName] = useState<"custom:reviewer" | "custom:second">("custom:reviewer");
			show = setName;
			useLayoutEffect(() => {
				if (name === "custom:reviewer") return;
				// Longer than one slice of React's scheduler: React 18 otherwise runs the passive effects in
				// the same task as the commit, before any microtask.
				const until = performance.now() + 20;
				while (performance.now() < until);
				// After this commit, but before React runs its passive effects.
				queueMicrotask(() => {
					answer();
					// The editor hears of it a few microtasks later.
					void (async () => {
						for (let turn = 0; turn < 10; turn += 1) await undefined;
						order.push("answered");
					})();
				});
			}, [name]);
			React.useEffect(() => {
				if (name !== "custom:reviewer") order.push("effects");
			}, [name]);
			return editor(name);
		}
		await act(async () => root.render(<Console />));
		await start(container);
		const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
		// `act` would run the passive effects before the answer.
		environment.IS_REACT_ACT_ENVIRONMENT = false;
		try {
			show?.("custom:second");
			for (let wait = 0; wait < 200 && order.length < 2; wait += 1)
				await new Promise((resolve) => setTimeout(resolve, 5));
		} finally {
			environment.IS_REACT_ACT_ENVIRONMENT = true;
		}
		expect(order).toEqual(["answered", "effects"]);
		expect(saved).toEqual([]);
		await act(async () => root.unmount());
		container.remove();
	});

	test("a removal is reported even when the reloaded roles no longer have the role", async () => {
		const { editor, second, saved, answer, start } = heldSave();
		const view = await render(editor());
		await start(view);
		await rerender(editor("custom:reviewer", [second]));
		expect(alertText(view)).toBe(DEFAULT_ADMIN_MESSAGES["roles.notFound"]);
		expect(saved).toEqual([]);
		answer();
		await settle();
		expect(saved).toEqual([{ ok: true, code: "SET", revision: "rev_10" }]);
	});

	test("a save that ends behind a Suspense fallback is not reported, and is shown afterwards", async () => {
		const { editor, saved, answer, start } = heldSave();
		const { boundary, suspend, resume } = suspendable();
		const view = await render(boundary(editor()));
		await start(view);
		suspend();
		await rerender(boundary(editor(), true));
		expect(fallbackShown(view)).toBe(true);
		answer();
		await settle();
		expect(saved).toEqual([]);
		resume();
		await settle();
		expect(fallbackShown(view)).toBe(false);
		expect(saved).toEqual([]);
		expect(buttons(view, "Saving…")).toHaveLength(0);
		expect(status(view)).toBe("Saved. Roles revision rev_10.");
		// The editor works again.
		await click(button(view, "Preview changes"));
		expect(blockers(view)).toEqual([]);
	});

	// `<Activity>` is new in React 19: there is nothing to test with React 18.
	if ("Activity" in React) {
		const hideable = (mode: "visible" | "hidden", node: ReactNode) => (
			<React.Activity mode={mode}>{node}</React.Activity>
		);

		test("a preview that ends while the editor is hidden is shown once it is visible again", async () => {
			const held = deferred<unknown>();
			const transport: CustomRoleOperatorTransport = {
				...operator(),
				preview: () => held.promise as never,
			};
			const editor = (
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					templates={templates}
				/>
			);
			const view = await render(hideable("visible", editor));
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(buttons(view, "Previewing…")).toHaveLength(1);
			await rerender(hideable("hidden", editor));
			held.resolve(previewed([change()]));
			await settle();
			await rerender(hideable("visible", editor));
			expect(buttons(view, "Previewing…")).toHaveLength(0);
			expect(status(view)).toBe("Ready to save 1 change(s).");
			expect(blockers(view)).toEqual([]);
			expect(saveButton(view).getAttribute("aria-disabled")).toBeNull();
		});

		test("a completed preview is invalidated when revision changes and returns while hidden", async () => {
			const transport = operator();
			const editor = (revision: string) => (
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					revision={revision}
					templates={templates}
				/>
			);
			const view = await render(hideable("visible", editor("rev_9")));
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(blockers(view)).toEqual([]);
			expect(saveButton(view).getAttribute("aria-disabled")).toBeNull();
			await rerender(hideable("hidden", editor("rev_9")));
			await rerender(hideable("hidden", editor("rev_10")));
			await rerender(hideable("hidden", editor("rev_9")));
			await rerender(hideable("visible", editor("rev_9")));
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
			expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
			await click(button(view, "Preview changes"));
			expect(blockers(view)).toEqual([]);
			expect(saveButton(view).getAttribute("aria-disabled")).toBeNull();
		});

		test("an in-flight preview started before hidden revision churn does not restore readiness", async () => {
			const held = deferred<unknown>();
			const transport: CustomRoleOperatorTransport = {
				...operator(),
				preview: () => held.promise as never,
			};
			const editor = (revision: string) => (
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[]}
					revision={revision}
					templates={templates}
				/>
			);
			const view = await render(hideable("visible", editor("rev_9")));
			await newRole(view);
			await click(button(view, "Preview changes"));
			expect(buttons(view, "Previewing…")).toHaveLength(1);
			await rerender(hideable("hidden", editor("rev_9")));
			await rerender(hideable("hidden", editor("rev_10")));
			await rerender(hideable("hidden", editor("rev_9")));
			held.resolve(previewed([change()]));
			await settle();
			await rerender(hideable("visible", editor("rev_9")));
			expect(buttons(view, "Previewing…")).toHaveLength(0);
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
			expect(saveButton(view).getAttribute("aria-disabled")).toBe("true");
		});

		test("a save that ends while the editor is hidden is not reported, and is shown afterwards", async () => {
			const { editor, saved, answer, start } = heldSave();
			const view = await render(hideable("visible", editor()));
			await start(view);
			await rerender(hideable("hidden", editor()));
			answer();
			await settle();
			expect(saved).toEqual([]);
			await rerender(hideable("visible", editor()));
			expect(saved).toEqual([]);
			expect(buttons(view, "Saving…")).toHaveLength(0);
			expect(status(view)).toBe("Saved. Roles revision rev_10.");
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
			// The editor works again.
			await click(button(view, "Preview changes"));
			expect(blockers(view)).toEqual([]);
		});

		test("a save result shown after reveal survives revision churn while hidden", async () => {
			const { editor, second, saved, answer, start } = heldSave();
			const roles = [existing, second];
			const view = await render(hideable("visible", editor("custom:reviewer", roles, "rev_9")));
			await start(view);
			await rerender(hideable("hidden", editor("custom:reviewer", roles, "rev_9")));
			await rerender(hideable("hidden", editor("custom:reviewer", roles, "rev_10")));
			await rerender(hideable("hidden", editor("custom:reviewer", roles, "rev_9")));
			answer();
			await settle();
			expect(saved).toEqual([]);
			await rerender(hideable("visible", editor("custom:reviewer", roles, "rev_9")));
			expect(saved).toEqual([]);
			expect(buttons(view, "Saving…")).toHaveLength(0);
			expect(status(view)).toBe("Saved. Roles revision rev_10.");
			expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		});

		test("a save that ends after the hidden editor is visible again is reported", async () => {
			const { editor, saved, answer, start } = heldSave();
			const view = await render(hideable("visible", editor()));
			await start(view);
			await rerender(hideable("hidden", editor()));
			await rerender(hideable("visible", editor()));
			answer();
			await settle();
			expect(saved).toHaveLength(1);
		});

		for (const [name, to, expected] of [
			["hidden is not reported", "hidden", ["answered, 0 reported", "effects ended"]],
			["shown again is reported", "visible", ["answered, 1 reported", "effects started"]],
		] as const) {
			test(`a save answered right after the editor is ${name}, before effects run`, async () => {
				const { editor, saved, answer, start } = heldSave();
				const container = document.createElement("div");
				document.body.append(container);
				const root = createRoot(container);
				let show: ((mode: "visible" | "hidden") => void) | undefined;
				let armed = false;
				const order: string[] = [];
				/** Its passive effects run together with the editor's. */
				function Passive() {
					React.useEffect(() => {
						order.push("effects started");
						return () => void order.push("effects ended");
					}, []);
					return null;
				}
				function Console() {
					const [mode, setMode] = useState<"visible" | "hidden">("visible");
					show = setMode;
					useLayoutEffect(() => {
						if (!armed) return;
						// See the test above: after this commit, but before React runs its passive effects.
						const until = performance.now() + 20;
						while (performance.now() < until);
						queueMicrotask(() => {
							answer();
							void (async () => {
								for (let turn = 0; turn < 10; turn += 1) await undefined;
								order.push(`answered, ${saved.length} reported`);
							})();
						});
					}, [mode]);
					return hideable(
						mode,
						<>
							<Passive />
							{editor()}
						</>,
					);
				}
				await act(async () => root.render(<Console />));
				await start(container);
				if (to === "visible") await act(async () => show?.("hidden"));
				order.length = 0;
				armed = true;
				const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
				// `act` would run the passive effects before the answer.
				environment.IS_REACT_ACT_ENVIRONMENT = false;
				try {
					show?.(to);
					for (let wait = 0; wait < 200 && order.length < 2; wait += 1)
						await new Promise((resolve) => setTimeout(resolve, 5));
				} finally {
					environment.IS_REACT_ACT_ENVIRONMENT = true;
				}
				expect(order).toEqual([...expected]);
				await settle();
				expect(saved).toHaveLength(to === "visible" ? 1 : 0);
				await act(async () => root.unmount());
				container.remove();
			});
		}
	}

	test("a preview started before the effects of new props have run still completes", async () => {
		const transport = operator();
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		let reload: ((revision: string) => void) | undefined;
		let early: (() => void) | undefined;
		function Console() {
			const [revision, setRevision] = useState("rev_8");
			reload = setRevision;
			useLayoutEffect(() => {
				// After this commit, but before React runs its passive effects.
				if (early !== undefined) queueMicrotask(early);
			}, [revision]);
			return (
				<CustomRoleEditor
					operatorTransport={transport}
					tenantId="t1"
					roles={[other]}
					revision={revision}
					templates={templates}
				/>
			);
		}
		await act(async () => root.render(<Console />));
		await newRole(container);
		const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
		// `act` would run the passive effects before the click.
		environment.IS_REACT_ACT_ENVIRONMENT = false;
		try {
			early = () => button(container, "Preview changes").click();
			reload?.("rev_9");
			for (let wait = 0; wait < 200 && status(container) === ""; wait += 1)
				await new Promise((resolve) => setTimeout(resolve, 5));
		} finally {
			environment.IS_REACT_ACT_ENVIRONMENT = true;
		}
		expect(transport.previews).toMatchObject([{ expectedRevision: "rev_9" }]);
		expect(status(container)).toBe("Ready to save 1 change(s).");
		expect(buttons(container, "Previewing…")).toHaveLength(0);
		expect(saveButton(container).getAttribute("aria-disabled")).toBeNull();
		await act(async () => root.unmount());
		container.remove();
	});

	test("a role being removed has no template to choose, and any edit drops its preview", async () => {
		const transport = operator({
			preview: [previewed([change({ name: "custom:reviewer", after: "retired" })])],
			usage: [counted([row({ label: "custom:reviewer" })])],
		});
		const view = await render(
			<CustomRoleEditor
				operatorTransport={transport}
				tenantId="t1"
				roles={[existing]}
				templates={templates}
				editing={{ resourceType: "project", name: "custom:reviewer" }}
			/>,
		);
		const template = labelled(view, "Template role") as HTMLSelectElement;
		expect(template.disabled).toBe(false);
		await click(labelled(view, "Remove this role"));
		expect(template.disabled).toBe(true);
		await click(button(view, "Preview changes"));
		expect(blockers(view)).toEqual([]);
		// Past the disabled control, as a script or extension could.
		await setValue(template, "viewer");
		expect(template.value).toBe("viewer");
		expect(blockers(view)).toEqual(["Preview the current draft before saving."]);
		await click(saveButton(view));
		expect(transport.saves).toHaveLength(0);
		await click(labelled(view, "Remove this role"));
		expect(template.disabled).toBe(false);
	});
});
