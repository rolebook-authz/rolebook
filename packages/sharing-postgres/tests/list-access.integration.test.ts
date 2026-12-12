import { afterAll, describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type ResourceSharing,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	type SharingListAccessScopeFactory,
	sharingAdapterContractSubjects,
	sharingListAccessContract,
	sharingListAccessScopeContract,
} from "@rolebook/sharing-testkit";
import { Pool } from "pg";
import {
	asSerializablePostgresTransaction,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

/*
 * ROLEBOOK-33 listAccess on PostgreSQL: the testkit's listAccess contract and its scope contract,
 * each on PGlite and on the real server when ROLEBOOK_POSTGRES_TEST_URL is set (CI runs it on
 * PostgreSQL 18 with ROLEBOOK_REQUIRE_POSTGRES=1). Every real-server fixture works in its own
 * schema and drops it afterwards.
 */

interface Database {
	readonly executor: ParameterizedSqlExecutor;
	/** Run statements that may hold several commands, such as a migration. */
	exec(sql: string): Promise<void>;
	/** The schema application tables live in. */
	readonly schema: string;
}

function pgliteQueryExecutor(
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

const pglites: PGlite[] = [];

async function openPglite(): Promise<Database> {
	// Retire finished databases so the WASM heaps do not accumulate.
	await Promise.all(pglites.splice(0).map((database) => database.close()));
	const database = new PGlite();
	pglites.push(database);
	const transaction: ParameterizedSqlExecutor["transaction"] = async (_options, operation) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			return operation(
				asSerializablePostgresTransaction(
					pgliteQueryExecutor(current, async () => {
						throw new Error("Nested transactions are not supported by the test executor");
					}),
				),
			);
		});
	await database.exec("CREATE SCHEMA app");
	return {
		executor: pgliteQueryExecutor(database, transaction),
		exec: async (sql) => {
			await database.exec(sql);
		},
		schema: "app",
	};
}

const pools: Pool[] = [];
const schemas: string[] = [];

async function openServer(): Promise<Database> {
	const schema = `rb33_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	pools.push(pool);
	schemas.push(schema);
	const executor = createPgExecutor(pool);
	await executor.query(`CREATE SCHEMA ${schema}`);
	return {
		executor,
		exec: async (sql) => {
			await pool.query(sql);
		},
		schema,
	};
}

afterAll(async () => {
	await Promise.all(pglites.splice(0).map((database) => database.close()));
	try {
		if (schemas.length > 0 && pools[0])
			await pools[0].query(`DROP SCHEMA IF EXISTS ${schemas.join(", ")} CASCADE`);
	} finally {
		await Promise.all(pools.splice(0).map((pool) => pool.end()));
	}
}, 120_000);

function descriptor(schema: string, ancestors: boolean): PostgresResourceDescriptor {
	return {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "project", id: String(row.id) },
				ancestors ? [{ type: "workspace", id: String(row.workspace_id) }] : [],
				{ archived: row.visibility === "archived" },
			),
	};
}

/** Application and sharing tables in a fresh database, with the adapter over them. */
async function prepare(
	open: () => Promise<Database>,
	ancestors: boolean,
	fence: (tenantId: string, subjects: readonly { type: string; id: string }[]) => boolean,
	clock?: { now(): Date },
	resourceSqlType: "text" | "uuid" = "text",
) {
	const database = await open();
	const resource = { ...descriptor(database.schema, ancestors), resourceSqlType };
	await database.executor.query(
		`CREATE TABLE "${database.schema}".project (workspace_id text NOT NULL, id ${resourceSqlType} NOT NULL, version text NOT NULL, visibility text NOT NULL DEFAULT 'private', PRIMARY KEY (workspace_id, id))`,
	);
	for (const migration of createResourceSharingMigrations(resource))
		await database.exec(migration.sql);
	let seeding = false;
	const adapter = createPostgresSharingAdapter({
		executor: database.executor,
		resource,
		...(clock === undefined ? {} : { clock }),
		lockEligibleSubjects: async ({ tenantId, subjects }) => seeding || fence(tenantId, subjects),
		// The same in-process answer for strict listing pages, which cannot run a locking fence. It
		// depends on no time, so it carries no expiry.
		readEligibleSubjects: async ({ tenantId, subjects }) => ({
			eligible: seeding || fence(tenantId, subjects),
			expiryDependencies: [],
		}),
		lockInvitationRecipient: async ({ verification }) =>
			verification.recipient.type === "subject" &&
			verification.recipient.subject.type === verification.subject.type &&
			verification.recipient.subject.id === verification.subject.id,
	});
	async function seed(
		tenantId: string,
		id: string,
		owner: { readonly type: string; readonly id: string },
		memberships: readonly {
			readonly subject: { readonly type: string; readonly id: string };
			readonly role: string;
			readonly expiresAt?: Date;
		}[],
		at: Date,
	): Promise<void> {
		await database.executor.query(
			`INSERT INTO "${database.schema}".project (workspace_id, id, version) VALUES ($1, $2, '1')`,
			[tenantId, id],
		);
		seeding = true;
		try {
			const initialized = await adapter.initializeResource({
				tenantId,
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: at,
			});
			if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
		} finally {
			seeding = false;
		}
		for (const membership of memberships)
			await database.executor.query(
				`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
				[
					tenantId,
					id,
					membership.subject.type,
					membership.subject.id,
					membership.role,
					at,
					owner.type,
					owner.id,
					membership.expiresAt ?? null,
				],
			);
	}
	async function archive(tenantId: string, id: string): Promise<void> {
		await database.executor.query(
			`UPDATE "${database.schema}".project SET visibility = 'archived', version = version || '+' WHERE workspace_id = $1 AND id = $2`,
			[tenantId, id],
		);
	}
	return { adapter, seed, archive };
}

const contractIds: ReadonlySet<string> = new Set(
	Object.values(sharingAdapterContractSubjects)
		.map((subject) => subject.id)
		.filter((id) => id !== sharingAdapterContractSubjects.outsider.id),
);

function unused(name: string): never {
	throw new Error(`${name} is not used by the listAccess contract`);
}

/** The adapter-contract fixture the listAccess contract needs: adapter, clock and seeding. */
function contractFactory(
	open: () => Promise<Database>,
	resourceSqlType: "text" | "uuid" = "text",
): SharingAdapterContractFactory {
	return {
		async create() {
			// The time the case runs: strict pages judge expiry by the database clock, so the fixture's
			// clock (which the module and ordinary reads use) starts at real time too.
			let now = new Date(Math.floor(Date.now() / 1_000) * 1_000);
			const clock = { now: () => new Date(now) };
			const { adapter, seed } = await prepare(
				open,
				false,
				(tenantId, subjects) =>
					tenantId === "tenant_a" &&
					subjects.every((subject) => subject.type === "team" || contractIds.has(subject.id)),
				clock,
				resourceSqlType,
			);
			const sharing: ResourceSharing<SharingResourceConfigurations> = {
				forTenant: () => unused("the fixture's sharing instance"),
			};
			return {
				adapter,
				sharing,
				now: () => clock.now(),
				setNow: (value) => {
					now = new Date(value);
				},
				seed: (id = "project_1", memberships = []) =>
					seed("tenant_a", id, sharingAdapterContractSubjects.owner, memberships, clock.now()),
				seedInTenant: (tenantId, id) =>
					seed(tenantId, id, sharingAdapterContractSubjects.owner, [], clock.now()),
				readAudits: () => unused("readAudits"),
				revokeTenantEligibility: () => unused("revokeTenantEligibility"),
				useNonBooleanFences: () => unused("useNonBooleanFences"),
				useNonBooleanFactRevalidation: () => unused("useNonBooleanFactRevalidation"),
			};
		},
	};
}

/** The scope-contract fixture: resources under their tenant's workspace. */
function scopeFactory(open: () => Promise<Database>): SharingListAccessScopeFactory {
	return {
		async create({ clock }) {
			const { adapter, seed, archive } = await prepare(
				open,
				true,
				(tenantId) => tenantId === "tenant_a",
				clock,
			);
			return {
				adapter,
				archive: ({ tenantId, id }) => archive(tenantId, id),
				seed: ({ tenantId, id, owner, memberships = [] }) =>
					seed(tenantId, id, owner, memberships, new Date("2026-01-01T00:00:00.000Z")),
			};
		},
	};
}

// PGlite is not the checked `createPgExecutor` pool, so it cannot offer strict listing pages: the
// listing contracts run on the real PostgreSQL 18 server below, and PGlite must refuse a strict
// page as `capability_missing`, never answer a weaker one.
describe("PGlite strict listing profile", () => {
	for (const type of ["text", "uuid"] as const)
		test(`${type} resources refuse both listings and preserve permissions()`, async () => {
			const fixture = await contractFactory(openPglite, type).create();
			const id = type === "uuid" ? crypto.randomUUID() : "project_1";
			await fixture.seed(id, [{ subject: sharingAdapterContractSubjects.viewer, role: "viewer" }]);
			const tenant = createSharing({
				definition: defineSharing({
					policy: definePolicy({
						resources: { project: { actions: ["read"] } },
						roles: {
							owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
							viewer: {
								scope: "project",
								rules: [{ effect: "allow", permission: "project:read" }],
							},
						},
					}),
					resources: {
						project: {
							memberRoles: { viewer: "viewer" },
							ownershipRole: "owner",
							actions: { read: "project:read" },
							management: {
								members: "project:read",
								invitations: "project:read",
								ownership: "project:read",
							},
							adapter: fixture.adapter,
						},
					},
				}),
				identity: {
					async resolvePrincipal(input) {
						return {
							eligible: true,
							subject: input.subject,
							tenantScope: { type: "workspace", id: input.tenantId },
							assignments: [],
						};
					},
					async resolvePagePrincipal(input) {
						return {
							principal: {
								eligible: true,
								subject: input.subject,
								tenantScope: { type: "workspace", id: input.tenantId },
								assignments: [],
							},
							expiryDependencies: [],
							epoch: "pglite-profile",
							revision: "1",
						};
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				clock: { now: () => fixture.now() },
			}).forTenant({ tenantId: "tenant_a", actor: sharingAdapterContractSubjects.viewer });
			for (const call of [
				() => tenant.listAccess({ type: "project", limit: 10 }),
				() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			])
				await expect(call()).rejects.toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "capability_missing",
				});
			const direct = await tenant.permissions({ resource: { type: "project", id } });
			expect(direct.ok).toBe(true);
		}, 60_000);
});

const server = postgresTestUrl ? describe : describe.skip;

server("real PostgreSQL listAccess contract", () => {
	for (const contract of sharingListAccessContract(contractFactory(openServer)))
		test(contract.name, contract.run, 120_000);
});

server("real PostgreSQL listAccess scope contract", () => {
	for (const contract of sharingListAccessScopeContract(scopeFactory(openServer)))
		test(contract.name, contract.run, 120_000);
});
