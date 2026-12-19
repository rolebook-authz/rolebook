import { runConnectorConformance } from "@rolebook/connector-protocol/testing";
import { createGuardrails } from "@rolebook/guardrails";
import { sha256 } from "../src/commands.js";
import { createConsoleGuardrails, createSqlConnectorStateStore } from "../src/index.js";
import {
	connectorFor,
	DISABLED_TENANT,
	document,
	ENVIRONMENT,
	type Harness,
	openHarness,
	PRIYA,
	PROJECT,
	policyHash,
	TENANT,
} from "./fixture.js";

const roles = [
	{
		label: "custom:reader" as const,
		resourceType: "project",
		name: "Reader",
		template: "viewer",
		rules: [{ effect: "allow" as const, permission: "project:read" }],
		revision: 1,
		expectedRevision: 0,
		available: true,
	},
];

const guardrails = {
	format: "rolebook.guardrails/1" as const,
	policies: [
		{
			id: "no-deletes",
			name: "Projects are not deleted from here",
			status: "enforced" as const,
			when: [{ field: "permission", operator: "isAnyOf" as const, values: ["project:delete"] }],
			effect: { type: "block" as const },
		},
	],
};

runConnectorConformance({
	async start(cloud, key) {
		const harness: Harness = await openHarness();
		await harness.seedOutbox(3);
		// The guardrails instance reads the same store the connector records the set in.
		const connect = () => {
			const state = createSqlConnectorStateStore({
				executor: harness.executor,
				dialect: "sqlite",
				environmentId: ENVIRONMENT,
			});
			return connectorFor(harness, cloud.url, [key], {
				state,
				guardrails: createConsoleGuardrails({ compile: createGuardrails, state }),
			});
		};
		let connector = connect();
		await connector.start();
		return {
			stop: async () => {
				await connector.stop();
				await harness.dispose();
			},
			restart: async () => {
				await connector.stop();
				connector = connect();
				await connector.start();
			},
			advanceClock: async (ms) => {
				harness.offset.ms += ms;
			},
			execute: {
				tenantId: TENANT,
				change: { kind: "changeRole", resource: PROJECT, subject: PRIYA, role: "viewer" },
			},
			invitation: {
				tenantId: TENANT,
				change: {
					kind: "issueInvitation",
					resource: PROJECT,
					recipient: { type: "email", email: "invite@northwind.example" },
					role: "viewer",
					expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				},
			},
			disabledTenantId: DISABLED_TENANT,
			policy: { number: 1, hash: policyHash, document },
			tenantRoles: { tenantId: TENANT, revision: 1, hash: sha256(roles), roles },
			guardrails: { number: 1, hash: sha256(guardrails), document: guardrails },
			// A local Sharing transaction cannot be terminated from the connector.
			enforcedTermination: false,
			durableReceipts: true,
			pendingAudit: async () => (await harness.outbox.inspectPending({ limit: 500 })).length,
			maxConcurrentMutations: () => connector.maxConcurrentMutations,
		};
	},
});
