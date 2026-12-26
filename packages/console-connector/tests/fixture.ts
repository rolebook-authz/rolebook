import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createClient } from "@libsql/client";
import type {
	AppSchema,
	OutboxEvent,
	RolesDocument,
	SigningPublicKey,
} from "@rolebook/console-protocol";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type InspectionAuditEvent,
	type OutboxDeliveryEvent,
	type SharingClock,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteOutbox,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import {
	type BunSqliteStatementLike,
	createBunSqliteExecutor,
	type OwnedDatabase,
	type OwnedExecutor,
} from "@rolebook/sharing-sqlite/bun";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";
import { sha256 } from "../src/commands.js";
import {
	type ConsoleConnector,
	type ConsoleConnectorOptions,
	connectorStateMigrations,
	createConsoleConnector,
	createSqlConnectorStateStore,
} from "../src/index.js";

export const TENANT = "ws_northwind";
export const OTHER_TENANT = "ws_contoso";
export const DISABLED_TENANT = "ws_initech";
export const CONSOLE = { type: "service", id: "rolebook-console" } as const;
export const OWNER = { type: "user", id: "usr_owner" } as const;
export const PRIYA = { type: "user", id: "usr_priya" } as const;
export const DANA = { type: "user", id: "usr_dana" } as const;
export const PROJECT = { type: "project", id: "prj_1" } as const;
export const ENVIRONMENT = "env_test";
export const SERVICE_KEY = "test_key";
const OUTBOX_PREFIX = "ops";
const PEOPLE: ReadonlySet<string> = new Set([OWNER.id, PRIYA.id, DANA.id]);

export const roles = {
	workspace_console: {
		scope: "workspace",
		rules: [{ effect: "allow" as const, permission: "project:*" }],
	},
	project_owner: {
		scope: "project",
		rules: [{ effect: "allow" as const, permission: "project:*" }],
	},
	project_editor: {
		scope: "project",
		rules: [
			{ effect: "allow" as const, permission: "project:read" },
			{ effect: "allow" as const, permission: "project:update" },
		],
	},
	project_viewer: {
		scope: "project",
		rules: [{ effect: "allow" as const, permission: "project:read" }],
	},
};
const resources = {
	workspace: { actions: ["read"] },
	project: { parent: "workspace", actions: ["read", "update", "share", "inspect"] },
} as const;

export const document: RolesDocument = {
	format: "rolebook.roles/1",
	roles: Object.fromEntries(
		Object.entries(roles).map(([name, role]) => [name, { label: name, ...role }]),
	) as RolesDocument["roles"],
};

export const schema: AppSchema = {
	app: { name: "Fixture" },
	policySource: "console",
	tenantLabel: { singular: "Workspace", plural: "Workspaces" },
	policyResources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "update", "share", "inspect"] },
	},
	resourceTypes: [
		{
			type: "project",
			label: "Project",
			pluralLabel: "Projects",
			actions: [{ key: "read", permission: "project:read", label: "Read" }],
			memberRoles: [
				{ key: "viewer", role: "project_viewer", label: "Viewer" },
				{ key: "editor", role: "project_editor", label: "Editor" },
			],
			ownershipRole: "project_owner",
			management: {
				members: "project:share",
				invitations: "project:share",
				ownership: "project:share",
				inspect: "project:inspect",
			},
		},
	],
	subjectTypes: [{ type: "user", kind: "person", label: "Person" }],
	facts: [],
};

export interface Harness {
	readonly db: Database;
	readonly executor: ParameterizedSqliteExecutor;
	readonly offset: { ms: number };
	readonly inspections: InspectionAuditEvent[];
	readonly sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	/** The SQLite adapter behind `sharing`: its pruner and lifecycle seams. */
	readonly adapter: SqliteSharingAdapter;
	readonly outbox: ReturnType<typeof createSqliteProtectedWriteOutbox>;
	readonly clock: () => Date;
	membership(subject: { type: string; id: string }): Promise<string | undefined>;
	auditCount(action?: string): Promise<number>;
	seedOutbox(count: number, kind?: string): Promise<void>;
	toEvent(event: OutboxDeliveryEvent): OutboxEvent | undefined;
	dispose(): Promise<void>;
}

/**
 * A real SQLite database with Sharing, the policy store, the outbox and the connector tables. The
 * store and Sharing share one executor (Bun SQLite by default, or libSQL on the same file), so a
 * change commits its receipt in Sharing's own transaction.
 */
export type HarnessDriver = "bun" | "libsql" | "better-sqlite3" | "node:sqlite";

interface SyncStatement {
	readonly reader?: boolean;
	columns(): ReadonlyArray<{ readonly name: string }>;
	all(...values: unknown[]): unknown[];
	run(...values: unknown[]): { readonly changes: number | bigint };
}
interface SyncDatabase {
	exec(sql: string): unknown;
	prepare(sql: string): SyncStatement;
	close(): void;
}

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as new (
	path: string,
) => SyncDatabase & { readonly inTransaction: boolean };

/**
 * A new connection to `path` for the factory form, on better-sqlite3 or node:sqlite: WAL, durable
 * commits and no busy wait, as the path form sets them for bun:sqlite.
 */
function openSyncConnection(driver: "better-sqlite3" | "node:sqlite", path: string): OwnedDatabase {
	const better = driver === "better-sqlite3" ? new BetterSqlite(path) : undefined;
	const node = better ? undefined : new DatabaseSync(path);
	const database: SyncDatabase = better ?? (node as unknown as SyncDatabase);
	database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0");
	return {
		prepare(sql: string): BunSqliteStatementLike {
			const statement = database.prepare(sql);
			const reads = better ? statement.reader === true : statement.columns().length > 0;
			return {
				columnNames: reads ? statement.columns().map((column) => column.name) : [],
				all: (...values) => statement.all(...values),
				run: (...values) => statement.run(...values),
			};
		},
		get inTransaction() {
			return better ? better.inTransaction : (node as DatabaseSync).isTransaction;
		},
		close: () => database.close(),
	};
}

export async function openHarness(
	options: {
		readonly inspection?: boolean;
		readonly path?: string;
		readonly driver?: HarnessDriver;
		/** How long this Sharing instance serves its cached policy and roles. */
		readonly refreshIntervalMs?: number;
		/** Put something between Rolebook and its executor, such as an injected failure. */
		readonly wrap?: (executor: ParameterizedSqliteExecutor) => ParameterizedSqliteExecutor;
	} = {},
): Promise<Harness> {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-connector-"));
	const path = options.path ?? join(directory, "app.sqlite");
	// The test's own connection to the file; Rolebook's executor opens its own.
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	const libsql = options.driver === "libsql" ? createClient({ url: `file:${path}` }) : undefined;
	let bun: OwnedExecutor | undefined;
	const driver = options.driver ?? "bun";
	const own: ParameterizedSqliteExecutor = libsql
		? createLibsqlExecutor(() => libsql)
		: (bun =
				driver === "bun"
					? createBunSqliteExecutor(path)
					: createBunSqliteExecutor(() =>
							openSyncConnection(driver as "better-sqlite3" | "node:sqlite", path),
						));
	const executor = options.wrap ? options.wrap(own) : own;
	const offset = { ms: 0 };
	const clock = () => new Date(Date.now() + offset.ms);
	const sharingClock: SharingClock = { now: clock };
	await executor.query(
		"CREATE TABLE IF NOT EXISTS project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	await executor.query(
		"CREATE TABLE IF NOT EXISTS inspection_audit (inspection_id TEXT PRIMARY KEY, body TEXT NOT NULL)",
	);
	const descriptor = {
		resourceType: "project",
		table: "project",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [
				{ type: "workspace", id: String(row.workspace_id) },
			]),
	} as const;
	await applyResourceSharingMigrations(executor, descriptor);
	await applyPolicyStoreMigrations(executor);
	await applyProtectedWriteMigrations(executor, { tablePrefix: OUTBOX_PREFIX });
	for (const sql of connectorStateMigrations({ dialect: "sqlite" })) await executor.query(sql);
	const eligible = (tenantId: string, subject: { type: string; id: string }) =>
		(tenantId === TENANT || tenantId === OTHER_TENANT) &&
		(PEOPLE.has(subject.id) || (subject.type === CONSOLE.type && subject.id === CONSOLE.id));
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		clock: sharingClock,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: async ({ tenantId, subjects }) =>
			subjects.every((subject) => eligible(tenantId, subject)),
		readEligibleSubjects: async ({ tenantId, subjects }) => ({
			eligible: subjects.every((subject) => eligible(tenantId, subject)),
			expiryDependencies: [],
		}),
		revalidateAuthorizationFacts: async () => true,
	});
	const inspections: InspectionAuditEvent[] = [];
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
		policyStore: createSqlitePolicyStore({ executor }),
		clock: sharingClock,
		...(options.refreshIntervalMs === undefined
			? {}
			: { refreshIntervalMs: options.refreshIntervalMs }),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
		...(options.inspection
			? {
					inspection: {
						audit: {
							async append(event: InspectionAuditEvent) {
								await executor.query(
									"INSERT INTO inspection_audit (inspection_id, body) VALUES (?, ?) ON CONFLICT DO NOTHING",
									[event.inspectionId, JSON.stringify(event)],
								);
								inspections.push(event);
							},
						},
						limiter: {
							async acquire() {
								return { allowed: true as const, release() {} };
							},
						},
					},
				}
			: {}),
	});
	const seeded = await executor.query("SELECT 1 FROM project WHERE id = ?", [PROJECT.id]);
	if (!seeded.rows.length) {
		await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, 'v1')", [
			TENANT,
			PROJECT.id,
		]);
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
	}
	const outbox = createSqliteProtectedWriteOutbox({
		executor,
		tablePrefix: OUTBOX_PREFIX,
		environmentId: ENVIRONMENT,
	});
	return {
		db,
		executor,
		offset,
		inspections,
		sharing,
		adapter,
		outbox,
		clock,
		async membership(subject) {
			const result = await sharing
				.forTenant({ tenantId: TENANT, actor: OWNER })
				.describeAccess({ resource: PROJECT });
			if (!result.ok) throw new Error(result.code);
			return result.access.members.find(
				(member) => member.subject.type === subject.type && member.subject.id === subject.id,
			)?.role;
		},
		async auditCount(action) {
			const { rows } = await executor.query(
				`SELECT COUNT(*) AS n FROM project_rolebook_audit${action ? " WHERE action = ?" : ""}`,
				action ? [action] : [],
			);
			return Number(rows[0]?.n);
		},
		async seedOutbox(count, kind = "console.member.granted") {
			for (let i = 0; i < count; i++) {
				const receiptId = crypto.randomUUID();
				await executor.query(
					`INSERT INTO ops_receipt_v1 (environment_id, scope_id, actor_type, actor_id, idempotency_key, operation, payload_digest, receipt_id, result, metadata, sealed_at)
VALUES (?, ?, 'user', 'usr_owner', ?, 'project:update', ?, ?, '{}', '{}', ?)`,
					[ENVIRONMENT, TENANT, receiptId, "0".repeat(64), receiptId, Date.now()],
				);
				await executor.query(
					"INSERT INTO ops_outbox_v1 (environment_id, event_id, receipt_id, kind, payload) VALUES (?, ?, ?, ?, ?)",
					[
						ENVIRONMENT,
						`evt_${receiptId.replaceAll("-", "")}`,
						receiptId,
						kind,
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
		toEvent(event) {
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
		},
		async dispose() {
			await bun?.close();
			libsql?.close();
			db.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

export function connectorFor(
	harness: Harness,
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
		schema,
		state: createSqlConnectorStateStore({
			executor: harness.executor,
			dialect: "sqlite",
			environmentId: ENVIRONMENT,
		}),
		audit: { outbox: harness.outbox, toEvent: (event) => harness.toEvent(event), pollMs: 500 },
		authorizeAdministration: ({ principal }) =>
			principal.type === CONSOLE.type && principal.id === CONSOLE.id,
		exportInvitationTokens: true,
		clock: harness.clock,
		random: () => 0.01,
		...overrides,
	});
}

export const policyHash = sha256(document);
