/**
 * The connector conformance suite on a verified PostgreSQL 17 or 18 primary, where the connector
 * offers bounded transactions and durable receipts: `command.lookup` proves absence after its
 * delay. Runs only when ROLEBOOK_POSTGRES_TEST_URL is set.
 */
import { expect, test } from "bun:test";
import { runConnectorConformance } from "@rolebook/connector-protocol/testing";
import { createGuardrails } from "@rolebook/guardrails";
import { sha256 } from "../src/commands.js";
import { type ConsoleConnector, createConsoleGuardrails } from "../src/index.js";
import { DISABLED_TENANT, document, PRIYA, PROJECT, policyHash, TENANT } from "./fixture.js";
import { connectorForPostgres, openPostgresHarness, postgresUrl } from "./postgres-fixture.js";

test.skipIf(!postgresUrl)(
	"schema teardown drains the pool before removing outbox tables",
	async () => {
		const harness = await openPostgresHarness();
		// Hold a checkout like a claim that is still in progress when the connector stops.
		const client = await harness.pool.connect();
		const cleanup = harness.dispose();
		try {
			expect(harness.pool.ending).toBe(true);
			expect(harness.pool.ended).toBe(false);
			await client.query("SELECT 1 FROM ops_outbox_v1 LIMIT 1");
		} finally {
			client.release();
			await cleanup;
		}
		expect(harness.pool.ended).toBe(true);
	},
);

/**
 * Start `connector` and wait until a console accepted its clock: only a synchronized instance may
 * prove absence, and the suite's lookup must not race the handshake.
 */
async function started(connector: ConsoleConnector): Promise<ConsoleConnector> {
	const connected = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("The connector did not connect")), 5_000);
		connector.events.on("connected", () => {
			clearTimeout(timer);
			resolve();
		});
	});
	await connector.start();
	await connected;
	return connector;
}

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

if (postgresUrl)
	runConnectorConformance({
		async start(cloud, key) {
			const harness = await openPostgresHarness();
			await harness.seedOutbox(3);
			const connect = () => {
				const state = harness.state();
				return connectorForPostgres(harness, cloud.url, [key], {
					state,
					guardrails: createConsoleGuardrails({ compile: createGuardrails, state }),
				});
			};
			let connector = await started(connect());
			return {
				stop: async () => {
					await connector.stop();
					await harness.dispose();
				},
				restart: async () => {
					await connector.stop();
					connector = await started(connect());
				},
				advanceClock: async (ms) => {
					// The adapter reads the same clock, so the database clock the proof checks moves too.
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
				// A verified PostgreSQL 17/18 primary ends every change transaction at its deadline.
				enforcedTermination: true,
				durableReceipts: true,
				pendingAudit: async () => (await harness.outbox.inspectPending({ limit: 500 })).length,
				maxConcurrentMutations: () => connector.maxConcurrentMutations,
			};
		},
	});
