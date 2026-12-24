import { afterEach, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { createTenantAdminHandler } from "@rolebook/server";
import { createFixture, owner } from "../../client/tests/fixture.js";
import {
	type ApprovalRequest,
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryApprovalStore,
} from "../../guardrails/src/index.js";
import { ApprovalInbox, type GuardrailHoldTransport } from "../src/admin.js";
import { alertText, cleanup, render } from "./admin-helpers.js";

afterEach(cleanup);

const TENANT = "tenant_a";
const service = { type: "service", id: "api" };
const authorizer = createAuthorizer(
	definePolicy({
		version: "1",
		resources: { service: { actions: ["deploy"] } },
		roles: {
			developer: {
				scope: "service",
				rules: [{ effect: "allow", permission: "service:deploy" }],
			},
		},
	}),
);
const guardrails = createGuardrails({
	format: "rolebook.guardrails/1",
	policies: [
		{
			id: "deploys",
			name: "Deploys",
			status: "enforced",
			when: [{ field: "permission", operator: "isAnyOf", values: ["service:deploy"] }],
			effect: {
				type: "requireApproval",
				approvers: [{ type: "user", id: "carol" }],
				requestTtlSeconds: 3600,
				grantTtlSeconds: 600,
			},
		},
	],
});

/** A real approvals queue behind the real tenant-admin handler, one request per reason. */
async function inbox(reasons: readonly (string | undefined)[], stored?: Partial<ApprovalRequest>) {
	const approvals = createApprovals({
		store: createMemoryApprovalStore(),
		guardrails,
		tenant: TENANT,
	});
	for (const [index, reason] of reasons.entries()) {
		const subject = { type: "user", id: `developer-${index}` };
		const decision = createGuardedAuthorizer(authorizer, () => guardrails, { tenantId: TENANT })
			.bind({
				subject,
				principals: [],
				assignments: [
					{ subject, role: "developer", scope: { resource: service, appliesTo: "self" } },
				],
			})
			.check({ permission: "service:deploy", resource: trustedResource(service, []) });
		await approvals.request({ decision, ...(reason === undefined ? {} : { reason }) });
	}
	const handle = createTenantAdminHandler({
		sharing: createFixture().sharing,
		authorizeAdministration: () => ({ tenantId: TENANT, actor: owner }),
		approvals: () => ({
			...approvals,
			list: async (query) =>
				(await approvals.list(query as never)).map((row) => ({ ...row, ...stored })),
		}),
	});
	const holds: GuardrailHoldTransport = {
		list: async () => {
			const response = await handle(
				new Request("https://admin.example.test/v1/guardrails.approvals.list", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						origin: "https://admin.example.test",
					},
					body: "{}",
				}),
			);
			expect(response.status).toBe(200);
			return ((await response.json()) as { items: never }).items;
		},
	};
	return render(<ApprovalInbox holds={holds} initialTab="holds" />);
}

test("a hold requested with an empty reason is listed beside the others, without a reason", async () => {
	const view = await inbox(["ship the fix", "", undefined]);
	expect(alertText(view)).toBe("");
	for (const id of ["developer-0", "developer-1", "developer-2"])
		expect(view.textContent).toContain(id);
	const terms = [...view.querySelectorAll("dt")].filter((node) => node.textContent === "Reason");
	expect(terms.map((node) => node.nextElementSibling?.textContent)).toEqual(["ship the fix"]);
});

test("a hold already stored with an empty reason does not hide the queue", async () => {
	const view = await inbox([undefined], { reason: "" });
	expect(alertText(view)).toBe("");
	expect(view.textContent).toContain("developer-0");
	expect([...view.querySelectorAll("dt")].map((node) => node.textContent)).not.toContain("Reason");
});
