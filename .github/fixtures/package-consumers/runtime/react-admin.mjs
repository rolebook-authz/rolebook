// @rolebook/react/admin from the installed tarball, on Node, with the installed React: the
// entry loads on its own, exports no sharing bindings, and server rendering calls no transport.
import * as admin from "@rolebook/react/admin";
import {
	AccessExplainer,
	ApprovalInbox,
	CustomRoleEditor,
	DEFAULT_ADMIN_MESSAGES,
	PersonAccessView,
} from "@rolebook/react/admin";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { check, project, serveSharing } from "./react-server.mjs";

check(!("SharingProvider" in admin), "./admin must not export the sharing bindings");
check(!("createIntentRegistry" in admin), "./admin must not export core");
check(Object.isFrozen(DEFAULT_ADMIN_MESSAGES), "default admin messages must be frozen");

const { client, state } = serveSharing();
let calls = 0;
const never = () => {
	calls += 1;
	return new Promise(() => undefined);
};
const html = renderToString(
	createElement(
		"div",
		null,
		createElement(ApprovalInbox, { governance: { listRequests: never }, holds: { list: never } }),
		createElement(AccessExplainer, {
			// The installed client's `explain` fits the transport as is.
			transport: {
				explain: (input) => {
					calls += 1;
					return client.explain(input);
				},
			},
			request: { resource: project, action: "read" },
		}),
		createElement(PersonAccessView, {
			transport: { forPerson: never },
			subject: { type: "user", id: "viewer" },
			type: "project",
		}),
		createElement(CustomRoleEditor, {
			operatorTransport: { preview: never, usage: never, save: never },
			tenantId: "tenant_a",
			roles: [],
			templates: [{ resourceType: "project", role: "viewer", permissions: ["project:read"] }],
		}),
	),
);
check(html.includes('role="tablist"'), "the inbox must render its tabs");
check(html.includes('aria-busy="true"'), "server render must show the loading state");
check(calls === 0 && state.executes === 0, "server rendering must not call a transport");

console.log(JSON.stringify({ ok: true, admin: import.meta.resolve("@rolebook/react/admin") }));
