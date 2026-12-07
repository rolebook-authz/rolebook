// The @rolebook/react root entry from the installed tarball, on Node, with the installed React:
// server rendering is inert and per provider, and the root re-exports the same core.
import {
	AuditLog,
	createIntentRegistry,
	InviteMember,
	MembersList,
	OwnershipTransfer,
	SharingProvider,
} from "@rolebook/react";
import * as core from "@rolebook/react/core";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { check, project, serveSharing } from "./react-server.mjs";

check(createIntentRegistry === core.createIntentRegistry, "the root must re-export the same core");
check(!("SharingProvider" in core), "./core must not export React bindings");

const { client, state } = serveSharing();
let reads = 0;
const counting = {
	...client,
	describeAccess: (input) => {
		reads += 1;
		return client.describeAccess(input);
	},
};
const html = renderToString(
	createElement(
		SharingProvider,
		{
			client: counting,
			scope: { actor: "user:owner", tenant: "tenant_a", policy: "react-runtime" },
			actions: { members: "manage", invitations: "manage", ownership: "manage" },
			onInvitationIssued: () => undefined,
		},
		createElement(MembersList, { resource: project }),
		createElement(InviteMember, {
			resource: project,
			roles: [{ value: "viewer", label: "Viewer" }],
		}),
		createElement(OwnershipTransfer, { resource: project }),
		createElement(AuditLog, { resource: project }),
	),
);
check(html.includes("Loading access"), "server render must show the loading state");
check(html.includes('aria-labelledby="'), "sections must be labelled");
check(reads === 0 && state.executes === 0, "server rendering must not read or write");

console.log(
	JSON.stringify({
		ok: true,
		react: import.meta.resolve("@rolebook/react"),
		reactDom: import.meta.resolve("react-dom/server"),
	}),
);
