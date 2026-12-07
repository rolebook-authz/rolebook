import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { isPolicyStoreRowError, PolicyUnavailableError } from "@rolebook/sharing";
import {
	customRolesContract,
	policyStoreContract,
	policyVersionsContract,
	type SharingAdapterContractFactory,
	sharingAdapterContract,
	sharingAdapterContractSubjects,
} from "@rolebook/sharing-testkit";
import { Client } from "pg";
import {
	asSerializablePostgresTransaction,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	quoteIdentifier,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import {
	migratePolicyDatabase,
	type PolicyDatabase,
	grantPostgresEligibility,
	policyDatabaseFor,
	policyResource,
	policyStorePostgresFactory,
	policyVersionsPostgresFactory,
} from "./policy-postgres-harness.js";
import { postgresTestUrl as testUrl } from "./postgres-gate.js";

/** The one policy contract case that lists: strict pages need the checked createPgExecutor pool. */
const STRICT_LISTING_CASE = "reports the active policy version on a listing result";

const postgresDescribe = testUrl ? describe : describe.skip;
const { owner, editor } = sharingAdapterContractSubjects;
const actor = { type: owner.type, id: owner.id };
const schemas: string[] = [];

function sqlIdentifier(identifier: string): string {
	if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error("Unsafe test identifier");
	return `"${identifier}"`;
}

class PgExecutor implements ParameterizedSqlExecutor {
	constructor(
		private readonly url: string,
		private readonly schema: string,
	) {}

	private async connect(): Promise<Client> {
		const client = new Client({
			connectionString: this.url,
			application_name: `rolebook-policy:${this.schema}`,
			lock_timeout: 20_000,
			idle_in_transaction_session_timeout: 20_000,
			statement_timeout: 30_000,
			query_timeout: 45_000,
			connectionTimeoutMillis: 10_000,
		});
		// A session that afterEach ends reports here; the waiting query rejects anyway.
		client.on("error", () => undefined);
		await client.connect();
		await client.query(`SET search_path TO ${sqlIdentifier(this.schema)}, public`);
		return client;
	}

	async query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values: readonly SqlValue[] = [],
	): Promise<SqlResult<TRow>> {
		const client = await this.connect();
		try {
			const result =
				values.length === 0
					? await client.query<TRow>(sql)
					: await client.query<TRow>(sql, [...values]);
			return { rows: result.rows, rowCount: result.rowCount ?? 0 };
		} finally {
			await client.end();
		}
	}

	async transaction<T>(
		options: { readonly isolationLevel: "serializable" },
		operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	): Promise<T> {
		if (options.isolationLevel !== "serializable")
			throw new Error("Expected serializable transaction");
		const client = await this.connect();
		let started = false;
		try {
			await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			started = true;
			const transaction = {
				async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
					const result =
						values.length === 0
							? await client.query<TRow>(sql)
							: await client.query<TRow>(sql, [...values]);
					return { rows: result.rows, rowCount: result.rowCount ?? 0 };
				},
				async transaction() {
					throw new Error("Nested transactions are not supported by the contract executor");
				},
			} as unknown as SerializablePostgresTransaction;
			const result = await operation(transaction);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			if (started) await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			await client.end();
		}
	}
}

function resourceFor(schema: string, suffix: string): PostgresResourceDescriptor {
	return {
		...policyResource,
		table: [schema, "project"],
		sharingTablePrefix: `p${suffix}`,
	};
}

async function openPg(): Promise<PolicyDatabase> {
	if (!testUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `pol_${suffix}`;
	const admin = new PgExecutor(testUrl, "public");
	await admin.query(`CREATE SCHEMA ${sqlIdentifier(schema)}`);
	schemas.push(schema);
	const resource = resourceFor(schema, suffix);
	const executor = new PgExecutor(testUrl, schema);
	await executor.query(
		`CREATE TABLE ${quoteIdentifier([schema, "project"])} (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
	);
	const migrated = await migratePolicyDatabase((sql) => executor.query(sql), resource);
	return { ...migrated, executor };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolvePromise: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise() };
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < 5_000) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

/** Initialize without blocking, then pause the next mutation after its policy fence. */
function eligibilityHold(): {
	held: { promise: Promise<void> };
	release: { resolve(): void };
	arm(): void;
	lock(): Promise<boolean>;
} {
	const held = deferred();
	const release = deferred();
	let armed = false;
	return {
		held,
		release,
		arm() {
			armed = true;
		},
		async lock() {
			if (!armed) return true;
			held.resolve();
			await release.promise;
			return true;
		},
	};
}

/** A row lock does not show as an ungranted relation lock; the waiting statement does. */
async function waitForLockedQuery(
	source: {
		query(
			sql: string,
			values?: readonly SqlValue[],
		): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
	},
	table: string,
	label: string,
): Promise<void> {
	const started = Date.now();
	let activity = "";
	while (Date.now() - started < 5_000) {
		const seen = await source.query(
			`SELECT COALESCE(bool_or(wait_event_type = 'Lock' AND query LIKE $1), false) AS waiting,
  COALESCE(json_agg(left(query, 160))::text, '[]') AS activity
FROM pg_stat_activity
WHERE datname = current_database() AND pid <> pg_backend_pid()`,
			[`%${table}%`],
		);
		const row = seen.rows[0];
		activity = String(row?.activity ?? "");
		if (row?.waiting === true) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${label}. activity=${activity}`);
}

const digest = (byte: string) => `sha256:${byte.repeat(32)}`;
const now = new Date("2025-01-01T00:00:00.000Z");

async function activateGeneration(database: PolicyDatabase, value: string, generation: string) {
	const store = createPostgresPolicyStore({ executor: database.executor });
	await store.saveVersion({
		version: { digest: digest(value), document: "{}", createdAt: now, createdBy: actor },
		audit: { id: `save-${value}`, action: "policy.version_saved", actor, occurredAt: now },
	});
	const activated = await store.activate({
		digest: digest(value),
		expectedGeneration: generation,
		activatedAt: now,
		activatedBy: actor,
		audit: { id: `act-${value}`, action: "policy.activated", actor, occurredAt: now },
	});
	expect(activated.status).toBe("activated");
}

postgresDescribe("real PostgreSQL policy contracts", () => {
	const versions = policyVersionsPostgresFactory(openPg);
	const stores = policyStorePostgresFactory(openPg);
	for (const contract of [
		...policyVersionsContract(versions),
		...customRolesContract(versions),
		...policyStoreContract(stores),
	]) {
		if (contract.name === STRICT_LISTING_CASE) continue;
		test(contract.name, contract.run, 60_000);
	}

	// The adapter contract's two lookup cases on real PostgreSQL, over this harness's versioned
	// fixture: they need its sharing, adapter, clock, seed and audit, and (optionally) a whole-store
	// snapshot. The hooks only other cases use are not supplied and throw if reached.
	const lookupFactory: SharingAdapterContractFactory = {
		async create() {
			const fixture = await versions.create();
			const database = policyDatabaseFor(fixture.store);
			if (!database) throw new Error("missing policy database");
			const unused = () => {
				throw new Error("not used by the lookup cases");
			};
			return {
				sharing: fixture.sharing,
				adapter: fixture.adapter,
				readAudits: () => fixture.readAudits(),
				now: () => fixture.now(),
				setNow: (value: Date) => fixture.setNow(value),
				seed: (id?: string, memberships?: Parameters<typeof fixture.seed>[1]) =>
					fixture.seed(id, memberships),
				revokeTenantEligibility: unused,
				useNonBooleanFences: unused,
				useNonBooleanFactRevalidation: unused,
				async seedInTenant(tenantId: string, id: string) {
					// Eligible only while the resource is initialized, as the contract requires.
					grantPostgresEligibility(fixture.store, tenantId, sharingAdapterContractSubjects.owner);
					try {
						await fixture.seed(id, [], tenantId as "tenant_a");
					} finally {
						grantPostgresEligibility(
							fixture.store,
							tenantId,
							sharingAdapterContractSubjects.owner,
							false,
						);
					}
				},
				grantTenantEligibility: (tenantId: string, subject) =>
					grantPostgresEligibility(fixture.store, tenantId, subject),
				async deleteApplicationResource(resourceId: string, transaction: unknown) {
					await (transaction as SerializablePostgresTransaction).query(
						`DELETE FROM ${database.projectTable} WHERE workspace_id = $1 AND id = $2`,
						["tenant_a", resourceId],
					);
				},
				async moveApplicationResource(input) {
					const moved = await (input.transaction as SerializablePostgresTransaction).query(
						`UPDATE ${database.projectTable} SET workspace_id = $1, version = $2 WHERE workspace_id = 'tenant_a' AND id = $3 RETURNING 1`,
						[input.toTenantId, input.resultingResourceVersion, input.resourceId],
					);
					return moved.rows.length === 1 ? "applied" : "conflict";
				},
				// The fixture's schema is first on its search path and holds every table it creates;
				// `public` is the only other entry, and the contract role cannot create tables there.
				async storeSnapshot() {
					const tables = await database.executor.query<{ readonly name: string }>(
						`SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema = ANY (current_schemas(false))
ORDER BY 1`,
					);
					const dump: unknown[] = [];
					for (const { name } of tables.rows) {
						const rows = await database.executor.query(`SELECT * FROM ${name}`);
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
			};
		},
	};
	for (const contract of sharingAdapterContract(lookupFactory)) {
		if (!contract.name.startsWith("looks up") && !contract.name.startsWith("answers not_found"))
			continue;
		test(`adapter contract: ${contract.name}`, contract.run, 60_000);
	}

	// This harness's executor is not the checked createPgExecutor pool, so a strict listing page is
	// capability_missing here; the one listing policy case runs strictly on PostgreSQL 18 through
	// the checked pool (access-page-consistency.integration.test.ts, versioned sections).
	test("a versioned listing on this executor is capability_missing, never a weaker page", async () => {
		const fixture = await versions.create();
		await fixture.seed("project_1");
		const tenant = fixture.sharing.forTenant({
			tenantId: "tenant_a",
			actor: { type: "user", id: "owner" },
		});
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "capability_missing",
			});
		expect(
			policyVersionsContract(versions).some((entry) => entry.name === STRICT_LISTING_CASE),
		).toBe(true);
	}, 60_000);

	test("an activation waits for an in-flight mutation that holds the fence", async () => {
		const database = await openPg();
		await activateGeneration(database, "aa", "0");
		await database.executor.query(
			`INSERT INTO ${database.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
		);
		const gate = eligibilityHold();
		const adapter = createPostgresSharingAdapter({
			executor: database.executor,
			resource: database.resource,
			clock: { now: () => now },
			fencePolicy: createPostgresPolicyFence(),
			lockEligibleSubjects: () => gate.lock(),
		});
		await adapter.initializeResource({
			tenantId: "tenant_a",
			resourceId: "project_1",
			owner,
			actor: owner,
			occurredAt: now,
		});
		gate.arm();
		const applying = adapter.applyMutation({
			tenantId: "tenant_a",
			resourceId: "project_1",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
			actor: owner,
			requiredEligibleSubjects: [owner, editor],
			idempotencyKey: "grant-held",
			idempotencyFingerprint: "grant-held",
			mutation: { kind: "grantRole", subject: editor, role: "viewer" },
			audit: {
				id: "grant-held",
				tenantId: "tenant_a",
				resourceType: "project",
				resourceId: "project_1",
				actor: owner,
				action: "member.granted",
				occurredAt: now,
				idempotencyKey: "grant-held",
			},
		});
		let activating: Promise<unknown> = Promise.resolve();
		try {
			await Promise.race([
				gate.held.promise,
				new Promise((_resolve, reject) =>
					setTimeout(
						() => reject(new Error("the mutation did not reach the eligibility fence")),
						5_000,
					),
				),
			]);
			const store = createPostgresPolicyStore({ executor: database.executor });
			await store.saveVersion({
				version: { digest: digest("bb"), document: "{}", createdAt: now, createdBy: actor },
				audit: { id: "save-bb", action: "policy.version_saved", actor, occurredAt: now },
			});
			let activated = false;
			activating = store
				.activate({
					digest: digest("bb"),
					expectedGeneration: "1",
					activatedAt: now,
					activatedBy: actor,
					audit: { id: "act-wait", action: "policy.activated", actor, occurredAt: now },
				})
				.finally(() => {
					activated = true;
				});
			await waitForLockedQuery(
				database.executor,
				"rolebook_policy_active",
				"the activation to wait on the pointer",
			);
			expect(activated).toBe(false);
			const pointer = await database.executor.query<{ generation: string }>(
				`SELECT generation::text AS generation FROM rolebook_policy_active`,
			);
			expect(pointer.rows[0]?.generation).toBe("1");
			gate.release.resolve();
			expect(await applying).toMatchObject({ status: "applied" });
			expect(await activating).toMatchObject({ status: "activated", generation: "2" });
		} finally {
			gate.release.resolve();
			await Promise.allSettled([applying, activating]);
		}
	}, 60_000);

	test("a mutation behind a committed activation fails with POLICY_GENERATION_CHANGED", async () => {
		const database = await openPg();
		await activateGeneration(database, "aa", "0");
		await database.executor.query(
			`INSERT INTO ${database.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
		);
		const store = createPostgresPolicyStore({ executor: database.executor });
		await store.saveVersion({
			version: { digest: digest("bb"), document: "{}", createdAt: now, createdBy: actor },
			audit: { id: "save-bb", action: "policy.version_saved", actor, occurredAt: now },
		});
		const holder = await connectHolder(database);
		await holder.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
		await holder.query(`SELECT generation FROM rolebook_policy_active WHERE singleton FOR UPDATE`);
		await holder.query(
			`UPDATE rolebook_policy_active SET generation = generation + 1, digest = $1, activated_at = $2 WHERE singleton`,
			[digest("bb"), now],
		);
		const adapter = createPostgresSharingAdapter({
			executor: database.executor,
			resource: database.resource,
			clock: { now: () => now },
			fencePolicy: createPostgresPolicyFence(),
			lockEligibleSubjects: async () => true,
		});
		await adapter.initializeResource({
			tenantId: "tenant_a",
			resourceId: "project_1",
			owner,
			actor: owner,
			occurredAt: now,
		});
		const applying = adapter.applyMutation({
			tenantId: "tenant_a",
			resourceId: "project_1",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
			actor: owner,
			requiredEligibleSubjects: [owner, editor],
			idempotencyKey: "grant-behind",
			idempotencyFingerprint: "grant-behind",
			mutation: { kind: "grantRole", subject: editor, role: "viewer" },
			audit: {
				id: "grant-behind",
				tenantId: "tenant_a",
				resourceType: "project",
				resourceId: "project_1",
				actor: owner,
				action: "member.granted",
				occurredAt: now,
				idempotencyKey: "grant-behind",
			},
		});
		try {
			// A fresh connection: the holder's serializable snapshot does not see the waiter.
			await waitForLockedQuery(
				database.executor,
				"rolebook_policy_active",
				"the mutation to wait on the activation lock",
			);
			await holder.query("COMMIT");
			await holder.end();
			expect(await settledWithin(applying, 30_000, "the mutation behind the activation")).toEqual({
				status: "invalid",
				reason: "policy_generation_changed",
			});
		} finally {
			await holder.query("ROLLBACK").catch(() => undefined);
			await holder.end().catch(() => undefined);
			await settledWithin(applying, 30_000, "the mutation behind the activation").catch(
				() => undefined,
			);
		}
		const members = await database.executor.query<{ count: string }>(
			`SELECT count(*)::text AS count FROM ${database.memberTable} WHERE subject_id = 'editor'`,
		);
		expect(members.rows[0]?.count).toBe("0");
	}, 60_000);

	test("a first custom-role write cannot pass an in-flight mutation", async () => {
		const database = await openPg();
		await activateGeneration(database, "aa", "0");
		await database.executor.query(
			`INSERT INTO ${database.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
		);
		const gate = eligibilityHold();
		const adapter = createPostgresSharingAdapter({
			executor: database.executor,
			resource: database.resource,
			clock: { now: () => now },
			fencePolicy: createPostgresPolicyFence(),
			lockEligibleSubjects: () => gate.lock(),
		});
		await adapter.initializeResource({
			tenantId: "tenant_a",
			resourceId: "project_1",
			owner,
			actor: owner,
			occurredAt: now,
		});
		gate.arm();
		const applying = adapter.applyMutation({
			tenantId: "tenant_a",
			resourceId: "project_1",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
			actor: owner,
			requiredEligibleSubjects: [owner],
			idempotencyKey: "hold-revision",
			idempotencyFingerprint: "hold-revision",
			mutation: { kind: "grantRole", subject: editor, role: "viewer" },
			audit: {
				id: "hold-revision",
				tenantId: "tenant_a",
				resourceType: "project",
				resourceId: "project_1",
				actor: owner,
				action: "member.granted",
				occurredAt: now,
				idempotencyKey: "hold-revision",
			},
		});
		let writing: Promise<unknown> = Promise.resolve();
		try {
			await Promise.race([
				gate.held.promise,
				new Promise((_resolve, reject) =>
					setTimeout(
						() => reject(new Error("the mutation did not reach the eligibility fence")),
						5_000,
					),
				),
			]);
			const store = createPostgresPolicyStore({ executor: database.executor });
			let written = false;
			writing = store
				.writeTenantRole({
					role: {
						tenantId: "tenant_a",
						resourceType: "project",
						name: "custom:reader",
						template: "viewer",
						rules: "[]",
						createdAt: now,
						createdBy: actor,
						updatedAt: now,
						updatedBy: actor,
					},
					expectedRevision: "0",
					expectedGeneration: "1",
					audit: { id: "role-wait", action: "custom_role.defined", actor, occurredAt: now },
				})
				.finally(() => {
					written = true;
				});
			await waitForLockedQuery(
				database.executor,
				"rolebook_tenant_role_revision",
				"the custom-role write to wait on the revision lock",
			);
			expect(written).toBe(false);
			gate.release.resolve();
			expect(await applying).toMatchObject({ status: "applied" });
			expect(await writing).toMatchObject({ status: "applied", revision: "1" });
		} finally {
			gate.release.resolve();
			await Promise.allSettled([applying, writing]);
		}
	}, 60_000);

	test("policy locks never deadlock activation, custom-role writes and mutations", async () => {
		const database = await openPg();
		const violations: string[] = [];
		const watching = watchDeadlocks(database.executor, violations);
		await activateGeneration({ ...database, executor: watching }, "aa", "0");
		const store = createPostgresPolicyStore({
			executor: watching,
			serializableRetry: { attempts: 8 },
		});
		const adapter = createPostgresSharingAdapter({
			executor: watching,
			resource: database.resource,
			clock: { now: () => now },
			fencePolicy: createPostgresPolicyFence(),
			lockEligibleSubjects: async () => true,
			serializableRetry: { attempts: 8 },
		});
		for (let round = 0; round < 20; round += 1) {
			const resourceId = `project_${round}`;
			await database.executor.query(
				`INSERT INTO ${database.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', $1, 'v1', 'private')`,
				[resourceId],
			);
			await adapter.initializeResource({
				tenantId: "tenant_a",
				resourceId,
				owner,
				actor: owner,
				occurredAt: now,
			});
		}
		for (let round = 0; round < 20; round += 1) {
			const pause = () =>
				new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 20)));
			const resourceId = `project_${round}`;
			await Promise.all([
				(async () => {
					await pause();
					const pointer = await store.readActivePointer();
					const next = digest(round.toString(16).padStart(2, "0"));
					await store.saveVersion({
						version: { digest: next, document: "{}", createdAt: now, createdBy: actor },
						audit: {
							id: `dead-save-${round}`,
							action: "policy.version_saved",
							actor,
							occurredAt: now,
						},
					});
					const activated = await store.activate({
						digest: next,
						expectedGeneration: pointer.generation,
						activatedAt: now,
						activatedBy: actor,
						audit: { id: `dead-act-${round}`, action: "policy.activated", actor, occurredAt: now },
					});
					expect(["activated", "conflict", "already_active"]).toContain(activated.status);
				})(),
				(async () => {
					await pause();
					const revision = await store.readTenantRolesRevision({ tenantId: "tenant_a" });
					const written = await store.writeTenantRole({
						role: {
							tenantId: "tenant_a",
							resourceType: "project",
							name: `custom:r${round}`,
							template: "viewer",
							rules: "[]",
							createdAt: now,
							createdBy: actor,
							updatedAt: now,
							updatedBy: actor,
						},
						expectedRevision: revision,
						expectedGeneration: (await store.readActivePointer()).generation,
						audit: {
							id: `dead-role-${round}`,
							action: "custom_role.defined",
							actor,
							occurredAt: now,
						},
					});
					expect(["applied", "conflict", "generation_conflict"]).toContain(written.status);
				})(),
				(async () => {
					await pause();
					const pointer = await store.readActivePointer();
					const revision = await store.readTenantRolesRevision({ tenantId: "tenant_a" });
					const applied = await adapter.applyMutation({
						tenantId: "tenant_a",
						resourceId,
						expectedResourceVersion: "v1",
						expectedSharingRevision: "0",
						expectedPolicy: { generation: pointer.generation, tenantRolesRevision: revision },
						actor: owner,
						requiredEligibleSubjects: [owner, editor],
						idempotencyKey: `dead-grant-${round}`,
						idempotencyFingerprint: `dead-grant-${round}`,
						mutation: { kind: "grantRole", subject: editor, role: "viewer" },
						audit: {
							id: `dead-grant-${round}`,
							tenantId: "tenant_a",
							resourceType: "project",
							resourceId,
							actor: owner,
							action: "member.granted",
							occurredAt: now,
							idempotencyKey: `dead-grant-${round}`,
						},
					});
					expect(["applied", "invalid", "conflict"]).toContain(applied.status);
				})(),
			]);
		}
		expect(violations).toEqual([]);
	}, 120_000);

	test("writeTenantRole racing an in-flight mutation", async () => {
		const database = await openPg();
		await activateGeneration(database, "aa", "0");
		await database.executor.query(
			`INSERT INTO ${database.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
		);
		const gate = eligibilityHold();
		const adapter = createPostgresSharingAdapter({
			executor: database.executor,
			resource: database.resource,
			clock: { now: () => now },
			fencePolicy: createPostgresPolicyFence(),
			lockEligibleSubjects: () => gate.lock(),
		});
		await adapter.initializeResource({
			tenantId: "tenant_a",
			resourceId: "project_1",
			owner,
			actor: owner,
			occurredAt: now,
		});
		gate.arm();
		const applying = adapter.applyMutation(grant(database, "race-hold", "1", "0"));
		let writing: Promise<unknown> = Promise.resolve();
		try {
			await Promise.race([
				gate.held.promise,
				new Promise((_resolve, reject) =>
					setTimeout(
						() => reject(new Error("the mutation did not reach the eligibility fence")),
						5_000,
					),
				),
			]);
			const store = createPostgresPolicyStore({ executor: database.executor });
			writing = store.writeTenantRole(roleWrite("custom:racer", "0", "1"));
			await waitForLockedQuery(
				database.executor,
				"rolebook_tenant_role_revision",
				"writeTenantRole to wait",
			);
			gate.release.resolve();
			expect(await applying).toMatchObject({ status: "applied" });
			expect(await writing).toMatchObject({ status: "applied", revision: "1" });
		} finally {
			gate.release.resolve();
			await Promise.allSettled([applying, writing]);
		}

		const reverse = policyVersionsPostgresFactory(openPg);
		const fixture = await reverse.create();
		await fixture.seed();
		const current = await fixture.store.readTenantRolesRevision({ tenantId: "tenant_a" });
		fixture.beforeNextApply(async () => {
			const written = await fixture.store.writeTenantRole(
				roleWrite("custom:reverse", current, (await fixture.store.readActivePointer()).generation),
			);
			expect(written.status).toBe("applied");
		});
		const granted = await fixture.sharing
			.forTenant({ tenantId: "tenant_a", actor: owner })
			.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project_1" },
				subject: editor,
				role: "viewer",
				idempotencyKey: "reverse-role",
			});
		expect(granted.ok).toBe(false);
		if (!granted.ok) expect(granted.code).toBe("TENANT_ROLES_CHANGED");
	}, 60_000);

	test("tenant-role update and delete race", async () => {
		const database = await openPg();
		const store = createPostgresPolicyStore({ executor: database.executor });
		const defined = await store.writeTenantRole(roleWrite("custom:racer", "0", "0"));
		expect(defined).toMatchObject({ status: "applied", revision: "1" });
		const key = 42_001n;
		const holder = await connectHolder(database);
		await holder.query(`SELECT pg_advisory_lock($1::bigint)`, [key.toString()]);
		await database.executor.query(`
CREATE FUNCTION rolebook_hold_role() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_lock(42001::bigint);
  PERFORM pg_advisory_unlock(42001::bigint);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER rolebook_hold_role BEFORE INSERT OR UPDATE ON rolebook_tenant_role
FOR EACH ROW EXECUTE FUNCTION rolebook_hold_role();`);
		const updating = store.writeTenantRole({
			...roleWrite("custom:racer", "1", "0"),
			role: { ...roleWrite("custom:racer", "1", "0").role, rules: "[{}]" },
			audit: {
				id: "role-custom:racer-update",
				action: "custom_role.defined",
				actor,
				occurredAt: now,
			},
		});
		void updating.catch(() => undefined);
		let deleting: ReturnType<typeof store.deleteTenantRole> = Promise.resolve({
			status: "not_found",
		});
		try {
			await waitFor(async () => {
				const waiting = await holder.query<{ waiting: boolean }>(
					`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND NOT granted) AS waiting`,
				);
				return waiting.rows[0]?.waiting === true;
			}, "the role update to reach its lock");
			deleting = store.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:racer",
				expectedRevision: "1",
				deletedAt: now,
				deletedBy: actor,
				audit: { id: "race-delete", action: "custom_role.deleted", actor, occurredAt: now },
			});
			await waitForLockedQuery(
				{
					query: async (sql, values) => {
						const result = await holder.query(sql, values === undefined ? undefined : [...values]);
						return { rows: result.rows as Record<string, unknown>[] };
					},
				},
				"rolebook_tenant_role_revision",
				"the role delete to wait on the revision",
			);
			await holder.query(`SELECT pg_advisory_unlock($1::bigint)`, [key.toString()]);
			await holder.end();
			const [updated, deleted] = await settledWithin(
				Promise.all([updating, deleting]),
				30_000,
				"the racing role update and delete",
			);
			expect(updated.status).toBe("applied");
			expect(deleted.status).toBe("conflict");
		} finally {
			await holder
				.query(`SELECT pg_advisory_unlock($1::bigint)`, [key.toString()])
				.catch(() => undefined);
			await holder.end().catch(() => undefined);
			await settledWithin(
				Promise.allSettled([updating, deleting]),
				30_000,
				"the racing role update and delete",
			).catch(() => undefined);
		}
	}, 60_000);

	test("a role set's generation conflict for a tenant with no rows creates no revision row", async () => {
		const database = await openPg();
		const store = createPostgresPolicyStore({ executor: database.executor });
		const write = store.writeTenantRoleSet;
		if (!write) throw new Error("the PostgreSQL store implements writeTenantRoleSet");
		expect(
			await write.call(store, {
				tenantId: "tenant_a",
				define: [{ ...roleWrite("custom:new", "0", "9").role }],
				remove: [],
				expectedRevision: "0",
				expectedGeneration: "9",
				removedAt: now,
				removedBy: actor,
				audit: [
					{
						id: "gen-fresh",
						tenantId: "tenant_a",
						action: "custom_role.defined",
						resourceType: "project",
						roleName: "custom:new",
						actor,
						occurredAt: now,
					},
				],
			}),
		).toEqual({ status: "generation_conflict" });
		const rows = await database.executor.query<{ n: string }>(
			"SELECT count(*)::text AS n FROM rolebook_tenant_role_revision WHERE tenant_id = 'tenant_a'",
		);
		expect(rows.rows[0]?.n).toBe("0");
	}, 60_000);

	for (const first of ["writeTenantRole", "writeTenantRoleSet"] as const) {
		test(`a role set on a fresh tenant whose revision row a ${first} commits after its snapshot conflicts, never throws`, async () => {
			const database = await openPg();
			const other = createPostgresPolicyStore({ executor: database.executor });
			// The set pauses just before it inserts the tenant's revision row, once: by then its
			// snapshot is taken and it has read no row. The other writer then commits that row.
			let paused = false;
			const reachedInsert = deferred();
			const otherCommitted = deferred();
			const pausing: ParameterizedSqlExecutor = {
				query: (sql, values) => database.executor.query(sql, values),
				transaction: (options, operation) =>
					database.executor.transaction(options, async (transaction) =>
						operation(
							asSerializablePostgresTransaction({
								async query(sql, values) {
									if (!paused && /^INSERT INTO \S*tenant_role_revision/.test(sql)) {
										paused = true;
										reachedInsert.resolve();
										await otherCommitted.promise;
									}
									return transaction.query(sql, values);
								},
								transaction: transaction.transaction.bind(transaction),
							}),
						),
					),
			};
			const store = createPostgresPolicyStore({ executor: pausing });
			const write = store.writeTenantRoleSet;
			const otherWrite = other.writeTenantRoleSet;
			if (!write || !otherWrite)
				throw new Error("the PostgreSQL store implements writeTenantRoleSet");
			const setInput = (name: `custom:${string}`, id: string) => ({
				tenantId: "tenant_a",
				define: [{ ...roleWrite(name, "0", "0").role }],
				remove: [],
				expectedRevision: "0",
				expectedGeneration: "0",
				removedAt: now,
				removedBy: actor,
				audit: [
					{
						id,
						tenantId: "tenant_a",
						action: "custom_role.defined" as const,
						resourceType: "project",
						roleName: name,
						actor,
						occurredAt: now,
					},
				],
			});
			const setting = write.call(store, setInput("custom:late", "fresh-late"));
			void setting.catch(() => undefined);
			try {
				await settledWithin(reachedInsert.promise, 30_000, "the set to reach its insert");
				const committed =
					first === "writeTenantRole"
						? await other.writeTenantRole(roleWrite("custom:early", "0", "0"))
						: await otherWrite.call(other, setInput("custom:early", "fresh-early"));
				expect(committed).toMatchObject({ status: "applied", revision: "1" });
			} finally {
				otherCommitted.resolve();
			}
			const result = await settledWithin(setting, 30_000, "the paused set");
			expect(result).toEqual({ status: "conflict" });
			// Whichever way PostgreSQL reports the row it did not insert (no row from the insert, or a
			// serialization failure the store retries), the set answers the conflict and writes nothing.
			expect(paused).toBe(true);
			const roles = await other.readTenantRoles({ tenantId: "tenant_a" });
			expect(roles.revision).toBe("1");
			expect(roles.roles.map((role) => role.name)).toEqual(["custom:early"]);
		}, 60_000);
	}

	test("a role set waits on an in-flight role write and then conflicts, writing nothing", async () => {
		const database = await openPg();
		const store = createPostgresPolicyStore({ executor: database.executor });
		expect(await store.writeTenantRole(roleWrite("custom:keep", "0", "0"))).toMatchObject({
			status: "applied",
			revision: "1",
		});
		const key = 42_002n;
		const holder = await connectHolder(database);
		await holder.query(`SELECT pg_advisory_lock($1::bigint)`, [key.toString()]);
		await database.executor.query(`
CREATE FUNCTION rolebook_hold_set() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_lock(42002::bigint);
  PERFORM pg_advisory_unlock(42002::bigint);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER rolebook_hold_set BEFORE INSERT OR UPDATE ON rolebook_tenant_role
FOR EACH ROW EXECUTE FUNCTION rolebook_hold_set();`);
		const updating = store.writeTenantRole({
			...roleWrite("custom:keep", "1", "0"),
			audit: { id: "set-race-update", action: "custom_role.defined", actor, occurredAt: now },
		});
		void updating.catch(() => undefined);
		let setting: Promise<unknown> = Promise.resolve();
		try {
			await waitFor(async () => {
				const waiting = await holder.query<{ waiting: boolean }>(
					`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND NOT granted) AS waiting`,
				);
				return waiting.rows[0]?.waiting === true;
			}, "the role update to reach its lock");
			const write = store.writeTenantRoleSet;
			if (!write) throw new Error("the PostgreSQL store implements writeTenantRoleSet");
			setting = write.call(store, {
				tenantId: "tenant_a",
				define: [{ ...roleWrite("custom:new", "1", "0").role }],
				remove: [{ resourceType: "project", name: "custom:keep" }],
				expectedRevision: "1",
				expectedGeneration: "0",
				removedAt: now,
				removedBy: actor,
				audit: [
					{
						id: "set-race-d",
						tenantId: "tenant_a",
						action: "custom_role.defined",
						resourceType: "project",
						roleName: "custom:new",
						actor,
						occurredAt: now,
					},
					{
						id: "set-race-r",
						tenantId: "tenant_a",
						action: "custom_role.deleted",
						resourceType: "project",
						roleName: "custom:keep",
						actor,
						occurredAt: now,
					},
				],
			});
			void setting.catch(() => undefined);
			await waitForLockedQuery(
				{
					query: async (sql, values) => {
						const result = await holder.query(sql, values === undefined ? undefined : [...values]);
						return { rows: result.rows as Record<string, unknown>[] };
					},
				},
				"rolebook_tenant_role_revision",
				"the role set to wait on the revision",
			);
			await holder.query(`SELECT pg_advisory_unlock($1::bigint)`, [key.toString()]);
			await holder.end();
			const [updated, set] = await settledWithin(
				Promise.all([updating, setting]),
				30_000,
				"the racing role update and role set",
			);
			expect(updated).toMatchObject({ status: "applied", revision: "2" });
			expect(set).toEqual({ status: "conflict" });
			const roles = await store.readTenantRoles({ tenantId: "tenant_a" });
			expect(roles.revision).toBe("2");
			expect(roles.roles.map((role) => role.name)).toEqual(["custom:keep"]);
			expect(
				(await store.listAudit({ limit: 10, tenantId: "tenant_a" })).events.some((event) =>
					event.id.startsWith("set-race-"),
				),
			).toBe(false);
		} finally {
			await holder
				.query(`SELECT pg_advisory_unlock($1::bigint)`, [key.toString()])
				.catch(() => undefined);
			await holder.end().catch(() => undefined);
			await settledWithin(
				Promise.allSettled([updating, setting]),
				30_000,
				"the racing role update and role set",
			).catch(() => undefined);
		}
	}, 60_000);

	test("a role set waits on an in-flight publish and then conflicts on the generation", async () => {
		const database = await openPg();
		await activateGeneration(database, "aa", "0");
		const store = createPostgresPolicyStore({ executor: database.executor });
		await store.saveVersion({
			version: { digest: digest("bb"), document: "{}", createdAt: now, createdBy: actor },
			audit: { id: "save-bb", action: "policy.version_saved", actor, occurredAt: now },
		});
		const key = 42_003n;
		const holder = await connectHolder(database);
		await holder.query(`SELECT pg_advisory_lock($1::bigint)`, [key.toString()]);
		await database.executor.query(`
CREATE FUNCTION rolebook_hold_publish() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_lock(42003::bigint);
  PERFORM pg_advisory_unlock(42003::bigint);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER rolebook_hold_publish BEFORE INSERT ON rolebook_policy_activation
FOR EACH ROW EXECUTE FUNCTION rolebook_hold_publish();`);
		const activating = store.activate({
			digest: digest("bb"),
			expectedGeneration: "1",
			activatedAt: now,
			activatedBy: actor,
			audit: { id: "act-bb", action: "policy.activated", actor, occurredAt: now },
		});
		void activating.catch(() => undefined);
		let setting: Promise<unknown> = Promise.resolve();
		try {
			await waitFor(async () => {
				const waiting = await holder.query<{ waiting: boolean }>(
					`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND NOT granted) AS waiting`,
				);
				return waiting.rows[0]?.waiting === true;
			}, "the publish to reach its lock");
			const write = store.writeTenantRoleSet;
			if (!write) throw new Error("the PostgreSQL store implements writeTenantRoleSet");
			setting = write.call(store, {
				tenantId: "tenant_a",
				define: [{ ...roleWrite("custom:new", "0", "1").role }],
				remove: [],
				expectedRevision: "0",
				expectedGeneration: "1",
				removedAt: now,
				removedBy: actor,
				audit: [
					{
						id: "pub-race-d",
						tenantId: "tenant_a",
						action: "custom_role.defined",
						resourceType: "project",
						roleName: "custom:new",
						actor,
						occurredAt: now,
					},
				],
			});
			void setting.catch(() => undefined);
			await waitForLockedQuery(
				{
					query: async (sql, values) => {
						const result = await holder.query(sql, values === undefined ? undefined : [...values]);
						return { rows: result.rows as Record<string, unknown>[] };
					},
				},
				"rolebook_policy_active",
				"the role set to wait on the policy pointer",
			);
			await holder.query(`SELECT pg_advisory_unlock($1::bigint)`, [key.toString()]);
			await holder.end();
			const [activated, set] = await settledWithin(
				Promise.all([activating, setting]),
				30_000,
				"the racing publish and role set",
			);
			expect(activated).toMatchObject({ status: "activated", generation: "2" });
			expect(set).toEqual({ status: "generation_conflict" });
			const roles = await store.readTenantRoles({ tenantId: "tenant_a" });
			expect(roles.roles).toEqual([]);
		} finally {
			await holder
				.query(`SELECT pg_advisory_unlock($1::bigint)`, [key.toString()])
				.catch(() => undefined);
			await holder.end().catch(() => undefined);
			await settledWithin(
				Promise.allSettled([activating, setting]),
				30_000,
				"the racing publish and role set",
			).catch(() => undefined);
		}
	}, 60_000);

	test("an execution lookup reads only committed records, during and after an in-flight commit", async () => {
		const database = await openPg();
		await activateGeneration(database, "aa", "0");
		await database.executor.query(
			`INSERT INTO ${database.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
		);
		const gate = eligibilityHold();
		const adapter = createPostgresSharingAdapter({
			executor: database.executor,
			resource: database.resource,
			clock: { now: () => now },
			fencePolicy: createPostgresPolicyFence(),
			lockEligibleSubjects: () => gate.lock(),
		});
		await adapter.initializeResource({
			tenantId: "tenant_a",
			resourceId: "project_1",
			owner,
			actor: owner,
			occurredAt: now,
		});
		const read = () =>
			(adapter.lookupMutationIdempotency as NonNullable<typeof adapter.lookupMutationIdempotency>)({
				tenantId: "tenant_a",
				resourceId: "project_1",
				idempotencyKey: "lookup-in-flight",
				idempotencyFingerprint: "lookup-in-flight",
			});
		gate.arm();
		const applying = adapter.applyMutation(grant(database, "lookup-in-flight", "1", "0"));
		try {
			await Promise.race([
				gate.held.promise,
				new Promise((_resolve, reject) =>
					setTimeout(() => reject(new Error("the mutation did not reach its fence")), 5_000),
				),
			]);
			// The mutation holds its transaction open: its record is not committed, so not readable.
			expect(await settledWithin(read(), 10_000, "the lookup during the commit")).toEqual({
				status: "missing",
			});
			gate.release.resolve();
			expect(await applying).toMatchObject({ status: "applied" });
			expect(await read()).toMatchObject({ status: "already_applied" });
		} finally {
			gate.release.resolve();
			await Promise.allSettled([applying]);
		}

		// Through Sharing on the same server: the committed answer equals the replay's.
		const fixture = await policyVersionsPostgresFactory(openPg).create();
		await fixture.seed();
		const tenant = fixture.sharing.forTenant({ tenantId: "tenant_a", actor: owner });
		const command = {
			kind: "grantRole" as const,
			resource: { type: "project", id: "project_1" },
			subject: editor,
			role: "viewer",
			idempotencyKey: "lookup-real",
		};
		const lookup = tenant.lookupExecution;
		if (!lookup) throw new Error("createVersionedSharing tenants offer lookupExecution");
		expect(await lookup(command)).toEqual({ status: "not_found" });
		const applied = await tenant.execute(command);
		expect(applied.ok).toBe(true);
		const committed = await lookup(command);
		const replay = await tenant.execute(command);
		expect(replay).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		expect(committed).toEqual({ status: "committed", result: replay as never });
		expect(await lookup({ ...command, role: "editor" })).toEqual({ status: "different_command" });
	}, 60_000);

	test("a thrown policy fence rolls back", async () => {
		const fixture = await policyVersionsPostgresFactory(openPg).create();
		await fixture.seed();
		const before = await fixture.readAudits();
		fixture.throwFromNextFence();
		expect(
			(
				await rejectionOf(
					fixture.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).execute({
						kind: "grantRole",
						resource: { type: "project", id: "project_1" },
						subject: editor,
						role: "viewer",
						idempotencyKey: "thrown-fence",
					}),
				)
			).message,
		).toContain("policy fence failed");
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("missing policy database");
		const members = await database.executor.query<{ count: string }>(
			`SELECT count(*)::text AS count FROM ${database.memberTable} WHERE subject_id = 'editor'`,
		);
		expect(members.rows[0]?.count).toBe("0");
		expect(await fixture.store.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe("0");
		expect(await fixture.readAudits()).toEqual(before);
		const idempotency = await database.executor.query<{ count: string }>(
			`SELECT count(*)::text AS count FROM ${database.resource.sharingTablePrefix}_rolebook_idempotency WHERE idempotency_key = 'thrown-fence'`,
		);
		expect(idempotency.rows[0]?.count).toBe("0");
	}, 60_000);

	test("a failing policy audit insert rolls back", async () => {
		const database = await openPg();
		await database.executor.query(`
CREATE FUNCTION rolebook_fail_policy_audit() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'policy audit append failed';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER rolebook_fail_policy_audit BEFORE INSERT ON rolebook_policy_audit
FOR EACH ROW EXECUTE FUNCTION rolebook_fail_policy_audit();`);
		const store = createPostgresPolicyStore({ executor: database.executor });
		expect(
			(
				await rejectionOf(
					store.saveVersion({
						version: { digest: digest("aa"), document: "{}", createdAt: now, createdBy: actor },
						audit: { id: "audit-fails", action: "policy.version_saved", actor, occurredAt: now },
					}),
				)
			).message,
		).toContain("policy audit append failed");
		expect(await store.readVersion({ digest: digest("aa") })).toBeUndefined();
		expect((await store.listAudit({ limit: 10 })).events).toEqual([]);
	}, 60_000);

	test("counters exhaust at the bigint maximum", async () => {
		const database = await openPg();
		const store = createPostgresPolicyStore({ executor: database.executor });
		await store.saveVersion({
			version: { digest: digest("aa"), document: "{}", createdAt: now, createdBy: actor },
			audit: { id: "max-save", action: "policy.version_saved", actor, occurredAt: now },
		});
		await store.saveVersion({
			version: { digest: digest("bb"), document: "{}", createdAt: now, createdBy: actor },
			audit: { id: "max-save-b", action: "policy.version_saved", actor, occurredAt: now },
		});
		await database.executor.query(
			`UPDATE rolebook_policy_active SET generation = 9223372036854775806, digest = $1, activated_at = $2 WHERE singleton`,
			[digest("aa"), now],
		);
		const once = await store.activate({
			digest: digest("bb"),
			expectedGeneration: "9223372036854775806",
			activatedAt: now,
			activatedBy: actor,
			audit: { id: "max-act", action: "policy.activated", actor, occurredAt: now },
		});
		expect(once).toMatchObject({ status: "activated", generation: "9223372036854775807" });
		const exhausted = await store.activate({
			digest: digest("aa"),
			expectedGeneration: "9223372036854775807",
			activatedAt: now,
			activatedBy: actor,
			audit: { id: "max-act-2", action: "policy.activated", actor, occurredAt: now },
		});
		expect(exhausted.status).toBe("exhausted");
		await database.executor.query(
			`INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('tenant_a', 9223372036854775806)`,
		);
		const wrote = await store.writeTenantRole(
			roleWrite("custom:late", "9223372036854775806", "9223372036854775807"),
		);
		expect(wrote).toMatchObject({ status: "applied", revision: "9223372036854775807" });
		const blocked = await store.writeTenantRole(
			roleWrite("custom:later", "9223372036854775807", "9223372036854775807"),
		);
		expect(blocked.status).toBe("exhausted");
		expect(await store.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe(
			"9223372036854775807",
		);
	}, 60_000);

	test("a row-decoding error from the Postgres store is corruption, not unavailability", async () => {
		const fixture = await policyVersionsPostgresFactory(openPg).create();
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("missing policy database");
		await database.executor.query(
			`ALTER TABLE rolebook_policy_active DROP CONSTRAINT rolebook_policy_active_digest_fkey`,
		);
		await database.executor.query(
			`UPDATE rolebook_policy_active SET digest = 'not-a-digest' WHERE singleton`,
		);
		let corrupt = false;
		try {
			await fixture.store.readActivePointer();
		} catch (error) {
			corrupt = isPolicyStoreRowError(error);
		}
		expect(corrupt).toBe(true);
		fixture.setNow(new Date(fixture.now().getTime() + 1_000));
		const session = fixture.sharing.forTenant({ tenantId: "tenant_a", actor: owner });
		expect(
			await rejectionOf(
				session.authorize({ resource: { type: "project", id: "project_1" }, action: "read" }),
			),
		).toBeInstanceOf(PolicyUnavailableError);
		expect(
			await rejectionOf(
				session.authorize({ resource: { type: "project", id: "project_1" }, action: "read" }),
			),
		).toMatchObject({ code: "POLICY_UNAVAILABLE", reason: "POINTER_INVALID" });
	}, 60_000);

	test("the store returns decodable rows as records and only undecodable rows as UndecodableCustomRole", async () => {
		const fixture = await policyVersionsPostgresFactory(openPg).create();
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("missing policy database");
		const store = fixture.store;
		const generation = (await store.readActivePointer()).generation;
		const broken = roleWrite("custom:broken", "0", generation);
		expect(
			(
				await store.writeTenantRole({
					...broken,
					role: { ...broken.role, rules: "{" },
				})
			).status,
		).toBe("applied");
		const unknown = roleWrite("custom:unknown", "1", generation);
		expect(
			(
				await store.writeTenantRole({
					...unknown,
					role: { ...unknown.role, template: "missing" },
				})
			).status,
		).toBe("applied");
		const listed = await fixture.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed.ok).toBe(true);
		if (listed.ok) {
			expect(listed.roles.find((role) => role.name === "custom:broken")?.status).toBe("invalid");
			expect(listed.roles.find((role) => role.name === "custom:unknown")?.status).toBe(
				"template_missing",
			);
		}
		await database.executor.query(
			`ALTER TABLE rolebook_tenant_role DROP CONSTRAINT rolebook_tenant_role_defined_at_revision_check`,
		);
		await database.executor.query(
			`UPDATE rolebook_tenant_role SET defined_at_revision = 0 WHERE name = 'custom:broken'`,
		);
		const mixed = await store.readTenantRoles({ tenantId: "tenant_a" });
		expect(mixed.roles.find((role) => role.name === "custom:broken")).toEqual({
			resourceType: "project",
			name: "custom:broken",
			undecodable: true,
		});
		expect(mixed.roles.find((role) => role.name === "custom:unknown")).toMatchObject({
			rules: expect.any(String),
			template: "missing",
		});
		await database.executor.query(
			`ALTER TABLE rolebook_tenant_role_revision DROP CONSTRAINT rolebook_tenant_role_revision_revision_check`,
		);
		await database.executor.query(
			`UPDATE rolebook_tenant_role_revision SET revision = -1 WHERE tenant_id = 'tenant_a'`,
		);
		expect(await rejectionOf(store.readTenantRoles({ tenantId: "tenant_a" }))).toMatchObject({
			name: "PolicyStoreRowError",
		});
	}, 60_000);
});

afterAll(async () => {
	if (!testUrl || schemas.length === 0) return;
	const admin = new PgExecutor(testUrl, "public");
	// A test Bun abandoned at its timeout may still hold a session with open locks. Ending every
	// other session of this role first lets the schemas drop and lets the process exit; the count
	// goes to the log so a leak is visible instead of a hang.
	const stray = await admin.query<{ ended: string }>(
		`SELECT count(pg_terminate_backend(pid))::text AS ended FROM pg_stat_activity
WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()`,
	);
	if (stray.rows[0]?.ended !== "0") {
		console.warn(`policy concurrency contracts: ended ${stray.rows[0]?.ended} stray sessions`);
	}
	const failures: unknown[] = [];
	// Bounded chunks (fewer commits, within the per-transaction lock table): each migrated schema
	// now also carries the codec-v3 header relation, its triggers and guard functions, and ~50
	// separately committed drops measured 4.7 s against the 5 s hook. A chunk that fails falls back
	// to per-schema drops, so every failure is still attributed and reported (nothing skipped).
	const started = performance.now();
	let fallbacks = 0;
	for (let index = 0; index < schemas.length; index += 8) {
		const chunk = schemas.slice(index, index + 8);
		const chunkError = await admin
			.query(
				`DROP SCHEMA IF EXISTS ${chunk.map((schema) => sqlIdentifier(schema)).join(", ")} CASCADE`,
			)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		if (chunkError !== undefined) {
			// The chunk's own error is preserved in the log before the per-schema fallback.
			fallbacks += 1;
			const { code, message } = chunkError as { code?: unknown; message?: unknown };
			console.warn(
				`policy concurrency contracts: chunk drop failed (SQLSTATE ${String(code)}: ${String(message)}); per-schema fallback for ${chunk.length} schemas`,
			);
			for (const schema of chunk) {
				await admin
					.query(`DROP SCHEMA IF EXISTS ${sqlIdentifier(schema)} CASCADE`)
					.catch((error: unknown) => failures.push(error));
			}
		}
	}
	console.warn(
		`policy concurrency contracts: cleanup dropped ${schemas.length} schemas in ${Math.ceil(schemas.length / 8)} chunks, ${fallbacks} fallback(s), ${Math.round(performance.now() - started)} ms`,
	);
	if (failures.length > 0) throw failures[0];
	// Cleanup-only lifecycle allowance: measured chunked cleanup of 51
	// schemas was 2.7–4.5 s against Bun's 5 s default (gate-pg-policy-rep-1..3). No test, race,
	// client or server timeout is changed.
}, 30_000);

function watchDeadlocks(
	inner: ParameterizedSqlExecutor,
	violations: string[],
): ParameterizedSqlExecutor {
	const note = (sql: string, error: unknown) => {
		const code = (error as { code?: unknown }).code;
		if (code === "40P01" && /rolebook_policy_active|rolebook_tenant_role_revision/.test(sql)) {
			violations.push(sql);
		}
	};
	return {
		query: async (sql, values) => {
			try {
				return await inner.query(sql, values);
			} catch (error) {
				note(sql, error);
				throw error;
			}
		},
		transaction: (options, operation) =>
			inner.transaction(options, async (transaction) =>
				operation(
					asSerializablePostgresTransaction({
						async query(sql, values) {
							try {
								return await transaction.query(sql, values);
							} catch (error) {
								note(sql, error);
								throw error;
							}
						},
						transaction: transaction.transaction.bind(transaction),
					}),
				),
			),
	};
}

/**
 * A raw client that holds a lock for a race. The same server-side timeouts as PgExecutor: a test
 * that Bun abandons at its timeout keeps running, and without them its open transaction would
 * hold its locks until the process exits, which on a slow runner is never.
 */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error(`Expected an Error rejection, received ${String(error)}`);
	}
	throw new Error("Expected the promise to reject");
}

async function connectHolder(database: PolicyDatabase): Promise<Client> {
	const holder = new Client({
		connectionString: testUrl,
		application_name: `rolebook-policy:${schemaOf(database)}`,
		lock_timeout: 20_000,
		idle_in_transaction_session_timeout: 20_000,
		statement_timeout: 30_000,
		query_timeout: 45_000,
		connectionTimeoutMillis: 10_000,
	});
	holder.on("error", () => undefined);
	await holder.connect();
	await holder.query(`SET search_path TO ${sqlIdentifier(schemaOf(database))}, public`);
	return holder;
}

afterEach(async () => {
	if (!testUrl) return;
	const admin = new Client({
		connectionString: testUrl,
		application_name: "rolebook-policy-cleanup",
		connectionTimeoutMillis: 10_000,
	});
	admin.on("error", () => undefined);
	await admin.connect();
	try {
		await admin.query(
			`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
WHERE datname = current_database() AND usename = current_user AND application_name LIKE 'rolebook-policy:%' AND pid <> pg_backend_pid()`,
		);
	} finally {
		await admin.end();
	}
});

/** Settles when `promise` does, or after `ms`, so a stuck mutation cannot outlive its test. */
function settledWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
	});
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

function schemaOf(database: PolicyDatabase): string {
	const table = database.resource.table;
	const schema = typeof table === "string" ? "public" : table[0];
	if (!schema) throw new Error("policy test resource has no schema");
	return schema;
}

function grant(database: PolicyDatabase, key: string, generation: string, revision: string) {
	void database;
	return {
		tenantId: "tenant_a",
		resourceId: "project_1",
		expectedResourceVersion: "v1",
		expectedSharingRevision: "0",
		expectedPolicy: { generation, tenantRolesRevision: revision },
		actor: owner,
		requiredEligibleSubjects: [owner, editor],
		idempotencyKey: key,
		idempotencyFingerprint: key,
		mutation: { kind: "grantRole" as const, subject: editor, role: "viewer" as const },
		audit: {
			id: key,
			tenantId: "tenant_a",
			resourceType: "project",
			resourceId: "project_1",
			actor: owner,
			action: "member.granted" as const,
			occurredAt: now,
			idempotencyKey: key,
		},
	};
}

function roleWrite(name: `custom:${string}`, expectedRevision: string, expectedGeneration: string) {
	return {
		role: {
			tenantId: "tenant_a",
			resourceType: "project",
			name,
			template: "viewer",
			rules: "[]",
			createdAt: now,
			createdBy: actor,
			updatedAt: now,
			updatedBy: actor,
		},
		expectedRevision,
		expectedGeneration,
		audit: {
			id: `role-${name}`,
			action: "custom_role.defined" as const,
			actor,
			occurredAt: now,
		},
	};
}
