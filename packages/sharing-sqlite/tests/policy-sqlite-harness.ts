import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type PolicyStore,
	type SharingAdapter,
	type SharingAuditEvent,
	type SharingClock,
	type PagePrincipalEvidence,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	type PolicyStoreContractFactory,
	type PolicyVersionsContractFactory,
	type PolicyVersionsContractFixture,
	policyContractPolicies,
	sharingAdapterContractSubjects,
} from "@rolebook/sharing-testkit";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	quoteIdentifier,
	type SqliteResourceDescriptor,
	sharingTables,
} from "../src/index.js";
import { epochMilliseconds } from "../src/rows.js";
import { APPLICATION_SCHEMA, resource, temporaryDirectory } from "./support.js";

const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const { owner, editor, viewer, invitee } = sharingAdapterContractSubjects;
const eligibleIds = new Set<string>([owner.id, editor.id, viewer.id, invitee.id]);
const databases = new WeakMap<PolicyStore, PolicyDatabase>();
const busyRetry = Object.freeze({ attempts: 80, backoffMs: () => 15 });

export const policyResource = resource;

export interface PolicyDatabase {
	/**
	 * A connection of the test's own to the same file, never the executor's (file databases
	 * only): an in-memory database is private to its executor.
	 */
	readonly database?: Database;
	readonly executor: ParameterizedSqliteExecutor;
	readonly resource: SqliteResourceDescriptor;
	readonly projectTable: string;
	readonly memberTable: string;
	readonly auditTable: string;
	dispose(): Promise<void>;
}

export interface PolicyFile {
	readonly primary: PolicyDatabase;
	readonly secondary: PolicyDatabase;
	dispose(): Promise<void>;
}

function subjectEligible(
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
) {
	if (tenantId !== "tenant_a" && tenantId !== "tenant_c") return false;
	return subject.type === "team" || eligibleIds.has(subject.id);
}

async function migrate(executor: ParameterizedSqliteExecutor): Promise<void> {
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	for (const migration of createResourceSharingMigrations(policyResource)) {
		await executor.query(migration.sql);
	}
	await applyPolicyStoreMigrations(executor);
}

export async function openMemoryPolicyDatabase(): Promise<PolicyDatabase> {
	const executor = createBunSqliteExecutor(":memory:");
	await migrate(executor);
	const tables = sharingTables(policyResource);
	return {
		executor,
		resource: policyResource,
		projectTable: policyResource.table,
		memberTable: tables.member,
		auditTable: tables.audit,
		dispose: () => executor.close(),
	};
}

/**
 * Two executors, each on its own connection to one WAL file, so a held write lock surfaces as
 * SQLITE_BUSY; and one connection of the test's own (`primary.database`) for its direct edits.
 */
export async function openFilePolicyDatabase(): Promise<PolicyFile> {
	const directory = temporaryDirectory();
	const path = join(directory.path, "policy.sqlite");
	const primaryExecutor = createBunSqliteExecutor(path);
	const secondaryExecutor = createBunSqliteExecutor(path);
	await migrate(primaryExecutor);
	const own = new Database(path);
	const tables = sharingTables(policyResource);
	const view = (
		executor: typeof primaryExecutor,
		database: Database | undefined,
	): PolicyDatabase => ({
		...(database ? { database } : {}),
		executor,
		resource: policyResource,
		projectTable: policyResource.table,
		memberTable: tables.member,
		auditTable: tables.audit,
		async dispose() {
			await executor.close();
			database?.close();
		},
	});
	const primary = view(primaryExecutor, own);
	const secondary = view(secondaryExecutor, undefined);
	return {
		primary,
		secondary,
		async dispose() {
			await primary.dispose();
			await secondary.dispose();
			directory.dispose();
		},
	};
}

export function policyDatabaseFor(store: PolicyStore): PolicyDatabase | undefined {
	return databases.get(store);
}

function auditingExecutor(executor: ParameterizedSqliteExecutor): {
	readonly executor: ParameterizedSqliteExecutor;
	failNextAudit(): void;
} {
	let failAudit = false;
	return {
		failNextAudit() {
			failAudit = true;
		},
		executor: {
			query: (sql, values) => executor.query(sql, values),
			transaction: (options, operation) =>
				executor.transaction(options, async (transaction) =>
					operation({
						async query(sql, values) {
							if (failAudit && sql.includes("_policy_audit") && /^\s*INSERT/i.test(sql)) {
								failAudit = false;
								throw new Error("policy audit append failed");
							}
							return transaction.query(sql, values);
						},
						transaction: transaction.transaction.bind(transaction),
					}),
				),
		},
	};
}

function sqlInteger(value: string): string {
	if (!/^(0|[1-9][0-9]{0,18})$/.test(value)) throw new Error(`invalid counter ${value}`);
	return value;
}

async function dropDigestEquality(executor: ParameterizedSqliteExecutor): Promise<void> {
	await executor.query("PRAGMA foreign_keys = OFF");
	await executor.query(`CREATE TABLE rolebook_policy_active_rebuild (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  digest TEXT,
  activated_at INTEGER
) STRICT`);
	await executor.query(
		`INSERT INTO rolebook_policy_active_rebuild (singleton, generation, digest, activated_at)
SELECT singleton, generation, digest, activated_at FROM rolebook_policy_active`,
	);
	await executor.query("DROP TABLE rolebook_policy_active");
	await executor.query(
		"ALTER TABLE rolebook_policy_active_rebuild RENAME TO rolebook_policy_active",
	);
	await executor.query("PRAGMA foreign_keys = ON");
}

/** Store, fence, and versioned sharing for the policy contracts. */
export function policyVersionsSqliteFactory(
	open: () => Promise<PolicyDatabase> = openMemoryPolicyDatabase,
): PolicyVersionsContractFactory {
	return {
		async create() {
			const opened = await open();
			const { executor, resource: descriptor, projectTable, memberTable, auditTable } = opened;
			// The original store on the adapter's own executor, so a strict listing page reads its
			// state in the page's snapshot (a wrapper would be policy_evidence_missing). An unreachable
			// store is a real one: its active-pointer table is renamed away while "down".
			const store = createSqlitePolicyStore({ executor, busyRetry });
			databases.set(store, opened);
			let wall = Date.parse("2025-01-01T00:00:00.000Z");
			let mono = 0;
			const clock: SharingClock = { now: () => new Date(wall) };
			let throwNextFence = false;
			let nextApply: (() => Promise<void>) | undefined;
			const sqlite = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				clock,
				groupSubjectTypes: ["team"],
				busyRetry,
				fencePolicy: async (input) => {
					if (throwNextFence) {
						throwNextFence = false;
						throw new Error("policy fence failed");
					}
					return createSqlitePolicyFence()(input);
				},
				lockEligibleSubjects: async ({ tenantId, subjects }) =>
					subjects.every((subject) => subjectEligible(tenantId, subject)),
				// The same fixed rule as strict-page evidence; it depends on no time.
				readEligibleSubjects: async ({ tenantId, subjects }) => ({
					eligible: subjects.every((subject) => subjectEligible(tenantId, subject)),
					expiryDependencies: [],
				}),
				revalidateAuthorizationFacts: async () => true,
			});
			const adapter: SharingAdapter = {
				...sqlite,
				async applyMutation(input) {
					const hook = nextApply;
					nextApply = undefined;
					if (hook) await hook();
					return sqlite.applyMutation(input);
				},
			};
			let ids = 0;
			const definition = defineSharing({
				policy: policyContractPolicies.v1,
				resources: {
					project: {
						memberRoles: { editor: "project_editor", viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: {
							read: "project:read",
							comment: "project:comment",
							update: "project:update",
							export: "project:export",
						},
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter,
					},
				},
			});
			const identity = {
				async resolvePrincipal(input: {
					readonly tenantId: string;
					readonly subject: { readonly type: string; readonly id: string };
				}): Promise<TenantPrincipal> {
					const known = [owner, editor, viewer, invitee].find(
						(subject) => subject.type === input.subject.type && subject.id === input.subject.id,
					);
					return {
						eligible: subjectEligible(input.tenantId, input.subject),
						subject: input.subject,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: [],
						attributes: { email: known?.attributes?.email ?? `${input.subject.id}@example.test` },
						...(input.subject.type === "team" ? { group: true as const } : {}),
					};
				},
				/**
				 * Bracketed strict-page evidence: this identity's answers are fixed for the process
				 * (`eligibleIds` never changes), so one epoch and revision honestly cover them all.
				 */
				async resolvePagePrincipal(input: {
					readonly tenantId: string;
					readonly subject: { readonly type: string; readonly id: string };
				}): Promise<PagePrincipalEvidence> {
					return {
						principal: await identity.resolvePrincipal(input),
						expiryDependencies: [],
						epoch: "sqlite-policy-contract-static-identity",
						revision: "1",
					};
				},
				async matchesInvitationRecipient(input: {
					readonly principal: TenantPrincipal;
					readonly recipient: {
						readonly type: string;
						readonly subject?: { readonly type: string; readonly id: string };
						readonly email?: string;
					};
				}): Promise<boolean> {
					if (input.recipient.type === "email") {
						return input.principal.attributes?.email === input.recipient.email;
					}
					const subject = input.recipient.subject;
					return (
						subject?.type === input.principal.subject.type &&
						subject.id === input.principal.subject.id
					);
				},
			};
			const options = {
				definition,
				identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				clock,
				ids: { next: () => `policy-${++ids}` },
				policyStore: store,
				monotonicNow: () => mono,
				refreshIntervalMs: 1_000,
				maxStalenessMs: 5_000,
			};
			const sharing = (await createVersionedSharing(
				options,
			)) as PolicyVersionsContractFixture["sharing"];
			return {
				sharing,
				store,
				adapter,
				now: () => new Date(wall),
				setNow(value) {
					const next = value.getTime();
					const delta = next - wall;
					wall = next;
					if (delta > 0) mono += delta;
				},
				async seed(id = "project_1", memberships = [], tenantId = "tenant_a") {
					await executor.query(
						`INSERT INTO ${quoteIdentifier(projectTable)} (${descriptor.tenantColumn}, ${descriptor.idColumn}, version, visibility) VALUES (?, ?, 'v1', 'private')`,
						[tenantId, id],
					);
					const initialized = await sqlite.initializeResource({
						tenantId,
						resourceId: id,
						owner,
						actor: owner,
						occurredAt: clock.now(),
					});
					if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
					for (const membership of memberships) {
						await executor.query(
							`INSERT INTO ${quoteIdentifier(memberTable)}
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
							[
								tenantId,
								id,
								membership.subject.type,
								membership.subject.id,
								membership.role,
								epochMilliseconds(clock.now()),
								owner.type,
								owner.id,
							],
						);
					}
				},
				beforeNextApply(hook) {
					nextApply = hook;
				},
				createPeer: async () =>
					(await createVersionedSharing(options)) as PolicyVersionsContractFixture["sharing"],
				async setStoreUnavailable(unavailable) {
					const active = quoteIdentifier(["main", "rolebook_policy_active"]);
					const away = quoteIdentifier(["main", "rolebook_policy_active_down"]);
					await executor.query(
						unavailable
							? `ALTER TABLE ${active} RENAME TO "rolebook_policy_active_down"`
							: `ALTER TABLE ${away} RENAME TO "rolebook_policy_active"`,
					);
				},
				throwFromNextFence() {
					throwNextFence = true;
				},
				async readAudits() {
					const events = await executor.query<{
						action: SharingAuditEvent["action"];
						idempotency_key: string | null;
					}>(
						`SELECT action, idempotency_key FROM ${quoteIdentifier(auditTable)} ORDER BY occurred_at, event_id`,
					);
					return events.rows.map((event) => ({
						action: event.action,
						idempotencyKey: event.idempotency_key ?? "",
					}));
				},
			};
		},
	};
}

/** Policy store for `policyStoreContract`, including the exhaustion and audit seams. */
export function policyStoreSqliteFactory(
	open: () => Promise<PolicyDatabase> = openMemoryPolicyDatabase,
): PolicyStoreContractFactory {
	return {
		async create() {
			const opened = await open();
			const auditing = auditingExecutor(opened.executor);
			const store = createSqlitePolicyStore({ executor: auditing.executor, busyRetry });
			databases.set(store, opened);
			return {
				store,
				async storeSnapshot() {
					const tables = await opened.executor.query<{ readonly name: string }>(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
					);
					const dump: unknown[] = [];
					for (const { name } of tables.rows) {
						const rows = await opened.executor.query(
							`SELECT * FROM "${name.replaceAll('"', '""')}"`,
						);
						dump.push([
							name,
							rows.rows
								.map((row) =>
									JSON.stringify(row, (_key, value) =>
										typeof value === "bigint" ? `${value}n` : value,
									),
								)
								.sort(),
						]);
					}
					return JSON.stringify(dump);
				},
				failNextAudit() {
					auditing.failNextAudit();
				},
				async setCounters(input) {
					if (input.generation !== undefined) {
						const pointer = await store.readActivePointer();
						if (pointer.digest === null && input.generation !== "0") {
							await dropDigestEquality(opened.executor);
						}
						await opened.executor.query(
							`UPDATE rolebook_policy_active SET generation = ${sqlInteger(input.generation)} WHERE singleton = 1`,
						);
					}
					for (const [tenantId, revision] of Object.entries(input.tenantRevisions ?? {})) {
						if (!/^[A-Za-z0-9_-]+$/.test(tenantId)) throw new Error("invalid tenant");
						await opened.executor.query(
							`INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('${tenantId}', ${sqlInteger(revision)})
ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision`,
						);
					}
				},
			};
		},
	};
}
