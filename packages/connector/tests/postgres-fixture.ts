/**
 * The connector on a real PostgreSQL server: Sharing's PostgreSQL adapter, the policy store, the
 * protected-write outbox and the connector tables in one schema behind one `createPgExecutor` pool,
 * so a change commits its receipt in Sharing's own transaction and, on a verified PostgreSQL 17 or
 * 18 primary, runs bounded with proof of absence. Gated by ROLEBOOK_POSTGRES_TEST_URL; this file
 * never prints that URL.
 */
import { randomUUID } from "node:crypto";
import type { OutboxEvent, SigningPublicKey } from "@rolebook/connector-protocol";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type OutboxDeliveryEvent,
	type SharingClock,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteOutbox,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
} from "@rolebook/sharing-postgres";
import { Client, Pool } from "pg";
import {
	type ConsoleConnector,
	type ConsoleConnectorOptions,
	type ConnectorStateStore,
	connectorStateMigrations,
	createConsoleConnector,
	createSqlConnectorStateStore,
} from "../src/index.js";
import {
	CONSOLE,
	DANA,
	ENVIRONMENT,
	OTHER_TENANT,
	OWNER,
	PRIYA,
	PROJECT,
	roles,
	SERVICE_KEY,
	schema as appSchema,
	TENANT,
} from "./fixture.js";

export const postgresUrl = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;

const OUTBOX_PREFIX = "ops";
const PEOPLE: ReadonlySet<string> = new Set([OWNER.id, PRIYA.id, DANA.id]);
const resources = {
	workspace: { actions: ["read"] },
	project: { parent: "workspace", actions: ["read", "update", "share", "inspect"] },
} as const;

export interface PostgresHarness {
	readonly pool: Pool;
	readonly executor: ReturnType<typeof createPgExecutor>;
	readonly schema: string;
	readonly offset: { ms: number };
	readonly clock: () => Date;
	readonly sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	readonly outbox: ReturnType<typeof createPostgresProtectedWriteOutbox>;
	state(environmentId?: string): ConnectorStateStore;
	membership(subject: { type: string; id: string }): Promise<string | undefined>;
	query(sql: string, values?: readonly unknown[]): Promise<Record<string, unknown>[]>;
	seedOutbox(count: number): Promise<void>;
	toEvent(event: OutboxDeliveryEvent): OutboxEvent | undefined;
	dispose(): Promise<void>;
}

/** A fresh schema with the connector, Sharing and its stores; the adapter's clock is the harness's. */
export async function openPostgresHarness(): Promise<PostgresHarness> {
	if (!postgresUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
	const schema = `cn${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const pool = new Pool({
		connectionString: postgresUrl,
		max: 6,
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	// A session the server ended reports on its idle client; the pool replaces it.
	pool.on("error", () => {});
	const executor = createPgExecutor(pool);
	const offset = { ms: 0 };
	const clock = () => new Date(Date.now() + offset.ms);
	const sharingClock: SharingClock = { now: clock };
	await executor.query(`CREATE SCHEMA "${schema}"`);
	await executor.query(
		`CREATE TABLE "${schema}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
	);
	const descriptor = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [
				{ type: "workspace", id: String(row.workspace_id) },
			]),
	} as const satisfies PostgresResourceDescriptor;
	for (const step of [
		...createResourceSharingMigrations(descriptor),
		...createPolicyStoreMigrations(),
		...createProtectedWriteMigrations({ tablePrefix: OUTBOX_PREFIX }),
	])
		await executor.query(step.sql);
	for (const sql of connectorStateMigrations({ dialect: "postgres" })) await executor.query(sql);
	const eligible = (tenantId: string, subject: { type: string; id: string }) =>
		(tenantId === TENANT || tenantId === OTHER_TENANT) &&
		(PEOPLE.has(subject.id) || (subject.type === CONSOLE.type && subject.id === CONSOLE.id));
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		clock: sharingClock,
		fencePolicy: createPostgresPolicyFence(),
		lockEligibleSubjects: async ({ tenantId, subjects }) =>
			subjects.every((subject) => eligible(tenantId, subject)),
		readEligibleSubjects: async ({ tenantId, subjects }) => ({
			eligible: subjects.every((subject) => eligible(tenantId, subject)),
			expiryDependencies: [],
		}),
		revalidateAuthorizationFacts: async () => true,
	});
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}): Promise<TenantPrincipal> {
			const isConsole = input.subject.type === CONSOLE.type && input.subject.id === CONSOLE.id;
			return {
				eligible: eligible(input.tenantId, input.subject),
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: isConsole
					? [
							{
								subject: input.subject,
								role: "workspace_console",
								scope: {
									resource: { type: "workspace", id: input.tenantId },
									appliesTo: "descendants" as const,
								},
							},
						]
					: [],
				authorizationFacts: isConsole
					? [
							{
								type: "mapped-role",
								tenantId: input.tenantId,
								subject: input.subject,
								values: { role: "workspace_console" },
							},
						]
					: [],
				attributes: { email: `${input.subject.id}@example.test` },
			};
		},
		async matchesInvitationRecipient(input: {
			readonly principal: TenantPrincipal;
			readonly recipient: { readonly type: string; readonly email?: string };
		}) {
			return (
				input.recipient.type === "email" &&
				input.principal.attributes?.email === input.recipient.email
			);
		},
	};
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy: definePolicy({ version: "seed", resources, roles } as never),
			resources: {
				project: {
					adapter,
					ownershipRole: "project_owner",
					memberRoles: { viewer: "project_viewer", editor: "project_editor" },
					actions: { read: "project:read", update: "project:update" },
					management: {
						members: "project:share",
						invitations: "project:share",
						ownership: "project:share",
						inspect: "project:inspect",
					},
				},
			},
		}),
		identity,
		policyStore: createPostgresPolicyStore({ executor }),
		clock: sharingClock,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
	});
	await executor.query(
		`INSERT INTO "${schema}".project (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
		[TENANT, PROJECT.id],
	);
	const initialized = await adapter.initializeResource({
		tenantId: TENANT,
		resourceId: PROJECT.id,
		owner: OWNER,
		actor: OWNER,
		occurredAt: clock(),
	});
	if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
	const granted = await sharing.forTenant({ tenantId: TENANT, actor: OWNER }).execute({
		kind: "grantRole",
		resource: PROJECT,
		subject: PRIYA,
		role: "editor",
		idempotencyKey: "seed-priya",
	});
	if (!granted.ok) throw new Error(`seed grant failed: ${granted.code}`);
	const outbox = createPostgresProtectedWriteOutbox({
		executor,
		tablePrefix: OUTBOX_PREFIX,
		environmentId: ENVIRONMENT,
	});
	return {
		pool,
		executor,
		schema,
		offset,
		clock,
		sharing,
		outbox,
		state: (environmentId = ENVIRONMENT) =>
			createSqlConnectorStateStore({ executor, dialect: "postgres", environmentId }),
		async membership(subject) {
			const result = await sharing
				.forTenant({ tenantId: TENANT, actor: OWNER })
				.describeAccess({ resource: PROJECT });
			if (!result.ok) throw new Error(result.code);
			return result.access.members.find(
				(member) => member.subject.type === subject.type && member.subject.id === subject.id,
			)?.role;
		},
		async query(sql, values = []) {
			return (await executor.query(sql, values as never)).rows as Record<string, unknown>[];
		},
		async seedOutbox(count) {
			for (let i = 0; i < count; i++) {
				const receiptId = randomUUID();
				await executor.query(
					`INSERT INTO "${schema}".ops_receipt_v1 (environment_id, scope_id, actor_type, actor_id, idempotency_key, operation, payload_digest, receipt_id, result, metadata, sealed_at)
VALUES ($1, $2, 'user', 'usr_owner', $3, 'project:update', $4, $5, '{}'::jsonb, '{}'::jsonb, now())`,
					[ENVIRONMENT, TENANT, receiptId, "0".repeat(64), receiptId],
				);
				await executor.query(
					`INSERT INTO "${schema}".ops_outbox_v1 (environment_id, event_id, receipt_id, kind, payload) VALUES ($1, $2, $3, 'console.member.granted', $4::jsonb)`,
					[
						ENVIRONMENT,
						`evt_${receiptId.replaceAll("-", "")}`,
						receiptId,
						JSON.stringify({
							tenantId: TENANT,
							resource: PROJECT,
							actor: OWNER,
							subject: PRIYA,
							at: new Date().toISOString(),
						}),
					],
				);
			}
		},
		toEvent: toConsoleEvent,
		async dispose() {
			// A stopped audit stream can still have a claim in flight. Drain its transactions
			// before DROP SCHEMA takes exclusive locks on the outbox and quarantine tables.
			await pool.end();
			const cleanup = new Client({
				connectionString: postgresUrl,
				connectionTimeoutMillis: 10_000,
			});
			try {
				await cleanup.connect();
				await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			} finally {
				await cleanup.end();
			}
		},
	};
}

export function connectorForPostgres(
	harness: PostgresHarness,
	url: string,
	keys: readonly SigningPublicKey[],
	overrides: Partial<ConsoleConnectorOptions> = {},
): ConsoleConnector {
	return createConsoleConnector({
		url,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys: keys,
		sharing: harness.sharing,
		consolePrincipal: CONSOLE,
		isTenantEnabled: (tenantId) => tenantId === TENANT || tenantId === OTHER_TENANT,
		schema: appSchema,
		state: harness.state(),
		audit: { outbox: harness.outbox, toEvent: toConsoleEvent, pollMs: 500 },
		authorizeAdministration: ({ principal }) =>
			principal.type === CONSOLE.type && principal.id === CONSOLE.id,
		exportInvitationTokens: true,
		clock: harness.clock,
		random: () => 0.01,
		...overrides,
	});
}

function toConsoleEvent(event: OutboxDeliveryEvent): OutboxEvent | undefined {
	if (event.kind !== "console.member.granted") return undefined;
	const payload = event.payload as {
		tenantId: string;
		resource: { type: string; id: string };
		actor: { type: string; id: string };
		subject: { type: string; id: string };
		at: string;
	};
	return {
		id: event.eventId,
		tenantId: payload.tenantId,
		resourceType: payload.resource.type,
		resourceId: payload.resource.id,
		actor: payload.actor,
		action: "member.granted",
		subject: payload.subject,
		occurredAt: payload.at,
	};
}
