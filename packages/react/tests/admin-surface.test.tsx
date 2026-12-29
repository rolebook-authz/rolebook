import "./setup-dom.js";
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
	AccessExplainer,
	ApprovalInbox,
	CustomRoleEditor,
	DEFAULT_ADMIN_MESSAGES,
	PersonAccessView,
} from "../src/admin.js";
import { cleanup, render } from "./admin-helpers.js";

afterEach(cleanup);

describe("admin surface", () => {
	test("server rendering is inert: loading states only, no transport is called", () => {
		let calls = 0;
		const count = () => {
			calls += 1;
			return new Promise<never>(() => undefined);
		};
		const html = renderToString(
			createElement(
				"div",
				null,
				createElement(ApprovalInbox, {
					governance: { listRequests: count },
					holds: { list: count },
				}),
				createElement(AccessExplainer, {
					transport: { explain: count },
					request: { resource: { type: "project", id: "p1" }, action: "read" },
				}),
				createElement(PersonAccessView, {
					transport: { forPerson: count },
					subject: { type: "user", id: "u" },
					type: "project",
				}),
				createElement(CustomRoleEditor, {
					operatorTransport: { preview: count, usage: count, save: count },
					tenantId: "t1",
					roles: [],
					templates: [{ resourceType: "project", role: "viewer", permissions: ["project:read"] }],
				}),
			),
		);
		expect(calls).toBe(0);
		expect(html).toContain("Loading…");
		expect(html).toContain('aria-busy="true"');
		expect(html).toContain('role="tablist"');
		expect(html).toContain("Operator console only.");
	});

	test("default messages are frozen; overrides replace only string values", async () => {
		expect(Object.isFrozen(DEFAULT_ADMIN_MESSAGES)).toBe(true);
		const view = await render(
			<ApprovalInbox messages={{ "inbox.title": 5 as never, "inbox.tab.holds": "Holds" }} />,
		);
		expect(view.querySelector("h2")?.textContent).toBe("Approvals");
		expect(view.textContent).toContain("Holds");
	});
});
