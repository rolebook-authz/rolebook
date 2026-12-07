import { PGlite, type Transaction } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type PolicyStore,
	type SharingAdapter,
	type SharingAuditEvent,
	type SharingClock,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	type PolicyStoreContractFactory,
	type PolicyVersionsContractFactory,
	type PolicyVersionsContractFixture,
	policyContractPolicies,
	sharingAdapterContractSubjects,
} from "@rolebook/sharing-testkit";
import {
	asSerializablePostgresTransaction,
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	type PostgresTransactionOptions,
	quoteIdentifier,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
	sharingTables,
} from "../src/index.js";

const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const { owner, editor, viewer, invitee } = sharingAdapterContractSubjects;
const eligibleIds = new Set<string>([owner.id, editor.id, viewer.id, invitee.id]);
const openDatabases: PGlite[] = [];
const databases = new WeakMap<PolicyStore, PolicyDatabase>();

/** The database a contract fixture's store was opened on. */
const eligibilityGrants = new WeakMap<PolicyStore, Set<string>>();

/** Make `subject` eligible in `tenantId` for the fixture that owns `store`, or remove that grant. */
export function grantPostgresEligibility(
	store: PolicyStore,
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
	granted = true,
): void {
	const grants = eligibilityGrants.get(store);
	if (!grants) throw new Error("not a policy fixture store");
	const key = JSON.stringify([tenantId, subject.type, subject.id]);
	if (granted) grants.add(key);
	else grants.delete(key);
}

export function policyDatabaseFor(store: PolicyStore): PolicyDatabase | undefined {
	return databases.get(store);
}

export const policyResource = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
} as const satisfies PostgresResourceDescriptor;

export interface PolicyDatabase {
	readonly executor: ParameterizedSqlExecutor;
	readonly resource: PostgresResourceDescriptor;
	readonly projectTable: string;
	readonly memberTable: string;
	readonly auditTable: string;
}

function subjectEligible(
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
) {
	if (tenantId !== "tenant_a" && tenantId !== "tenant_c") return false;
	return subject.type === "team" || eligibleIds.has(subject.id);
}

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

export function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async <T>(
		_options: PostgresTransactionOptions,
		operation: (executor: SerializablePostgresTransaction) => Promise<T>,
	) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("Nested transactions are not supported by the test executor");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested)));
		});
	return queryExecutor(database, transaction);
}

export async function migratePolicyDatabase(
	exec: (sql: string) => Promise<unknown>,
	resource: PostgresResourceDescriptor,
): Promise<Omit<PolicyDatabase, "executor">> {
	for (const migration of createResourceSharingMigrations(resource)) await exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) await exec(migration.sql);
	const tables = sharingTables(resource);
	return {
		resource,
		projectTable: quoteIdentifier(resource.table),
		memberTable: tables.member,
		auditTable: tables.audit,
	};
}

async function pglitePolicyDatabase(): Promise<PolicyDatabase> {
	for (const retired of openDatabases.splice(0, openDatabases.length - 1)) await retired.close();
	const database = new PGlite();
	openDatabases.push(database);
	await database.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
	const migrated = await migratePolicyDatabase((sql) => database.exec(sql), policyResource);
	return { ...migrated, executor: pgliteExecutor(database) };
}

export async function closePolicyDatabases(): Promise<void> {
	await Promise.all(openDatabases.splice(0).map((database) => database.close()));
}

function wrapStore(inner: PolicyStore, down: { current: boolean }): PolicyStore {
	const guard = <T>(read: () => Promise<T>): Promise<T> =>
		down.current ? Promise.reject(new Error("store unavailable")) : read();
	return {
		readActivePointer: () => guard(() => inner.readActivePointer()),
		readVersion: (input) => guard(() => inner.readVersion(input)),
		listVersions: (input) => guard(() => inner.listVersions(input)),
		listActivations: (input) => guard(() => inner.listActivations(input)),
		saveVersion: (input) => guard(() => inner.saveVersion(input)),
		activate: (input) => guard(() => inner.activate(input)),
		readTenantRolesRevision: (input) => guard(() => inner.readTenantRolesRevision(input)),
		readTenantRoles: (input) => guard(() => inner.readTenantRoles(input)),
		writeTenantRole: (input) => guard(() => inner.writeTenantRole(input)),
		deleteTenantRole: (input) => guard(() => inner.deleteTenantRole(input)),
		writeTenantRoleSet: (input) =>
			guard(() => {
				const write = inner.writeTenantRoleSet;
				if (!write) throw new Error("the PostgreSQL policy store implements writeTenantRoleSet");
				return write.call(inner, input);
			}),
		listAudit: (input) => guard(() => inner.listAudit(input)),
		listTenantsWithCustomRoles: (input) => guard(() => inner.listTenantsWithCustomRoles(input)),
	};
}

/** Store, fence, and versioned sharing for the policy contracts. */
export function policyVersionsPostgresFactory(
	open: () => Promise<PolicyDatabase> = pglitePolicyDatabase,
): PolicyVersionsContractFactory {
	return {
		async create() {
			const opened = await open();
			const { executor, resource, projectTable, memberTable, auditTable } = opened;
			const down = { current: false };
			// Eligibility granted by tests on top of the fixed rule (see `grantPostgresEligibility`).
			const granted = new Set<string>();
			const eligible = (
				tenantId: string,
				subject: { readonly type: string; readonly id: string },
			) =>
				subjectEligible(tenantId, subject) ||
				granted.has(JSON.stringify([tenantId, subject.type, subject.id]));
			const store = wrapStore(createPostgresPolicyStore({ executor }), down);
			eligibilityGrants.set(store, granted);
			databases.set(store, opened);
			let wall = Date.parse("2025-01-01T00:00:00.000Z");
			let mono = 0;
			const clock: SharingClock = { now: () => new Date(wall) };
			let throwNextFence = false;
			let nextApply: (() => Promise<void>) | undefined;
			const postgres = createPostgresSharingAdapter({
				executor,
				resource,
				clock,
				groupSubjectTypes: ["team"],
				fencePolicy: async (input) => {
					if (throwNextFence) {
						throwNextFence = false;
						throw new Error("policy fence failed");
					}
					return createPostgresPolicyFence()(input);
				},
				lockEligibleSubjects: async ({ tenantId, subjects }) =>
					subjects.every((subject) => eligible(tenantId, subject)),
				revalidateAuthorizationFacts: async () => true,
			});
			const adapter: SharingAdapter = {
				...postgres,
				async applyMutation(input) {
					const hook = nextApply;
					nextApply = undefined;
					if (hook) await hook();
					return postgres.applyMutation(input);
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
						eligible: eligible(input.tenantId, input.subject),
						subject: input.subject,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: [],
						attributes: { email: known?.attributes?.email ?? `${input.subject.id}@example.test` },
						...(input.subject.type === "team" ? { group: true as const } : {}),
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
						`INSERT INTO ${projectTable} (${resource.tenantColumn}, ${resource.idColumn}, version, visibility) VALUES ($1, $2, 'v1', 'private')`,
						[tenantId, id],
					);
					const initialized = await postgres.initializeResource({
						tenantId,
						resourceId: id,
						owner,
						actor: owner,
						occurredAt: clock.now(),
					});
					if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
					for (const membership of memberships) {
						await executor.query(
							`INSERT INTO ${memberTable}
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
							[
								tenantId,
								id,
								membership.subject.type,
								membership.subject.id,
								membership.role,
								clock.now(),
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
				setStoreUnavailable(unavailable) {
					down.current = unavailable;
				},
				throwFromNextFence() {
					throwNextFence = true;
				},
				async readAudits() {
					const events = await executor.query<{
						action: SharingAuditEvent["action"];
						idempotency_key: string | null;
					}>(`SELECT action, idempotency_key FROM ${auditTable} ORDER BY occurred_at, event_id`);
					return events.rows.map((event) => ({
						action: event.action,
						idempotencyKey: event.idempotency_key ?? "",
					}));
				},
			};
		},
	};
}

function auditingExecutor(executor: ParameterizedSqlExecutor): {
	readonly executor: ParameterizedSqlExecutor;
	failNextAudit(): void;
} {
	let failAudit = false;
	return {
		failNextAudit() {
			failAudit = true;
		},
		executor: {
			query: (sql, values) => executor.query(sql, values),
			transaction: (transactionOptions, operation) =>
				executor.transaction(transactionOptions, async (transaction) =>
					operation(
						asSerializablePostgresTransaction({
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
				),
		},
	};
}

/** Policy store for `policyStoreContract`, including the exhaustion and audit seams. */
export function policyStorePostgresFactory(
	open: () => Promise<PolicyDatabase> = pglitePolicyDatabase,
): PolicyStoreContractFactory {
	return {
		async create() {
			const { executor } = await open();
			const auditing = auditingExecutor(executor);
			const store = createPostgresPolicyStore({ executor: auditing.executor });
			return {
				store,
				// Every table on this database's search path: the fixture's whole store.
				async storeSnapshot() {
					const tables = await executor.query<{ readonly name: string }>(
						`SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema = ANY (current_schemas(false))
ORDER BY 1`,
					);
					const dump: unknown[] = [];
					for (const { name } of tables.rows) {
						const rows = await executor.query(`SELECT * FROM ${name}`);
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
							await executor.query(`DO $$
DECLARE constraint_name text;
BEGIN
  SELECT conname INTO constraint_name FROM pg_constraint
  WHERE conrelid = 'rolebook_policy_active'::regclass AND contype = 'c'
    AND pg_get_expr(conbin, conrelid) LIKE '%digest%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE rolebook_policy_active DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$`);
						}
						await executor.query(
							`UPDATE rolebook_policy_active SET generation = $1::bigint WHERE singleton`,
							[input.generation],
						);
					}
					for (const [tenantId, revision] of Object.entries(input.tenantRevisions ?? {})) {
						await executor.query(
							`INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ($1, $2::bigint)
ON CONFLICT (tenant_id) DO UPDATE SET revision = EXCLUDED.revision`,
							[tenantId, revision],
						);
					}
				},
			};
		},
	};
}
