import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import type { ApplyMutationRequest } from "@rolebook/sharing";
import { Client } from "pg";
import {
	applyPostgresMigrations,
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresEligibilityFence,
	PostgresMigrationError,
	type PostgresResourceDescriptor,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
	sharingTables,
	withSerializableRetry,
} from "../src/index.js";

import { postgresTestUrl as testUrl } from "./postgres-gate.js";

const postgresDescribe = testUrl ? describe : describe.skip;
const now = new Date("2026-08-30T00:00:00.000Z");
const CONTRACT_RUN_SUFFIX_LENGTH = 20;

function concurrencySharingTablePrefix(suffix: string): string {
	// The longest derived identifier is `${prefix}_rolebook_idempotency_resource_fk`.
	// Keep this unique per random run while leaving headroom below PostgreSQL's 63-byte limit.
	return `rb_c_${suffix}`;
}

function ref(id: string): ResourceRef {
	return Object.freeze({ type: "user", id });
}

function sqlIdentifier(identifier: string): string {
	if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error("Unsafe test identifier");
	return `"${identifier}"`;
}

function qualified(schema: string, table: string): string {
	return `${sqlIdentifier(schema)}.${sqlIdentifier(table)}`;
}

/**
 * Bun's `expect(promise).resolves` and `.rejects` do not await: the matcher runs a nested event
 * loop until the promise settles. A test body Bun abandoned at its timeout keeps running, and if it
 * reaches one of those matchers, Bun cannot start the next test file until that promise settles.
 * No test or hook timeout applies to that wait. So this file awaits each promise and checks the
 * value instead.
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

/**
 * The sessions of one harness, named by `application_name` so the server can end them too. After
 * every test, afterEach ends the sessions of every harness opened so far, including one whose
 * test Bun abandoned before createHarness returned, and refuses new ones.
 */
interface SessionScope {
	readonly schema: string;
	readonly applicationName: string;
	readonly clients: Set<Client>;
	ended: boolean;
}

const sessionScopes = new Map<string, SessionScope>();

function openSessionScope(schema: string): void {
	sessionScopes.set(schema, {
		schema,
		applicationName: `rolebook-contract:${schema}`,
		clients: new Set(),
		ended: false,
	});
}

function refuseEndedScope(scope: SessionScope | undefined): void {
	if (scope?.ended) throw new Error(`The test that used ${scope.schema} has ended`);
}

/**
 * Every executor and raw client in this file connects here. The server-side timeouts bound a lock
 * wait, a statement, and an open transaction; the client-side ones bound a connect or a reply the
 * server never sends. The settings travel in the startup packet, not as SET round trips. Tests
 * that need a different value set it after connecting.
 */
async function connectClient(connectionString: string, schema?: string): Promise<Client> {
	const scope = schema === undefined ? undefined : sessionScopes.get(schema);
	if (schema !== undefined && !scope) throw new Error(`No harness owns ${schema}`);
	refuseEndedScope(scope);
	const client = new Client({
		connectionString,
		application_name: scope?.applicationName ?? "rolebook-contract",
		options:
			schema === undefined ? undefined : `-c search_path=${sqlIdentifier(schema)},pg_catalog`,
		lock_timeout: 20_000,
		idle_in_transaction_session_timeout: 20_000,
		statement_timeout: 30_000,
		query_timeout: 45_000,
		connectionTimeoutMillis: 10_000,
	});
	// A session that afterEach ends reports here; the query that was waiting on it rejects anyway.
	client.on("error", () => undefined);
	scope?.clients.add(client);
	client.once("end", () => scope?.clients.delete(client));
	await client.connect();
	if (scope?.ended) {
		await client.end();
		refuseEndedScope(scope);
	}
	return client;
}

/**
 * Ends the sessions of the given harnesses and drops their schemas. The server goes first: a
 * backend waiting on a lock does not notice its client leaving until the wait ends, and it keeps
 * every lock it holds until then. Returns how many sessions were still open.
 */
async function endSessionScopes(scopes: readonly SessionScope[]): Promise<number> {
	if (!testUrl || scopes.length === 0) return 0;
	for (const scope of scopes) scope.ended = true;
	const admin = await connectClient(testUrl);
	const failures: unknown[] = [];
	try {
		const terminated = await admin.query<{ readonly ended: string }>(
			`SELECT count(pg_terminate_backend(pid))::text AS ended FROM pg_stat_activity
WHERE datname = current_database() AND usename = current_user AND application_name = ANY($1::text[]) AND pid <> pg_backend_pid()`,
			[scopes.map((scope) => scope.applicationName)],
		);
		await Promise.all(scopes.flatMap((scope) => [...scope.clients].map((client) => client.end())));
		for (const scope of scopes) {
			await admin
				.query(`DROP SCHEMA IF EXISTS ${sqlIdentifier(scope.schema)} CASCADE`)
				.catch((error: unknown) => failures.push(error));
		}
		if (failures.length > 0) throw failures[0];
		return Number(terminated.rows[0]?.ended ?? 0);
	} finally {
		await admin.end();
	}
}

function sqlResult<TRow extends SqlRow>(result: {
	readonly rows: readonly TRow[];
	readonly rowCount: number | null;
}): SqlResult<TRow> {
	return { rows: result.rows, rowCount: result.rowCount ?? 0 };
}

class PostgresExecutor implements ParameterizedSqlExecutor {
	constructor(
		private readonly connectionString: string,
		private readonly options: {
			readonly schema?: string;
			readonly afterBegin?: () => Promise<void>;
		} = {},
	) {}

	private async connect(): Promise<Client> {
		return connectClient(this.connectionString, this.options.schema);
	}

	async query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values: readonly SqlValue[] = [],
	): Promise<SqlResult<TRow>> {
		const client = await this.connect();
		try {
			return sqlResult(await client.query<TRow>(sql, [...values]));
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
			await this.options.afterBegin?.();
			const transaction = {
				async query<TRow extends SqlRow = SqlRow>(
					sql: string,
					values: readonly SqlValue[] = [],
				): Promise<SqlResult<TRow>> {
					return sqlResult(await client.query<TRow>(sql, [...values]));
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

interface Deferred {
	readonly promise: Promise<void>;
	resolve(): void;
	reject(error: Error): void;
}

function deferred(): Deferred {
	let settled = false;
	let resolvePromise: () => void = () => undefined;
	let rejectPromise: (error: Error) => void = () => undefined;
	const promise = new Promise<void>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return {
		promise,
		resolve() {
			if (settled) return;
			settled = true;
			resolvePromise();
		},
		reject(error) {
			if (settled) return;
			settled = true;
			rejectPromise(error);
		},
	};
}

async function waitForGate(gate: Deferred, name: string, timeoutMs = 2_000): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			gate.promise,
			new Promise<void>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${name}`)),
					timeoutMs,
				);
			}),
		]);
	} catch (error) {
		const failure = error instanceof Error ? error : new Error(`Failed while waiting for ${name}`);
		gate.reject(failure);
		throw failure;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

class Rendezvous {
	private remaining: number;
	private readonly opened = deferred();

	constructor(
		private readonly name: string,
		participants: number,
		private readonly timeoutMs = 2_000,
	) {
		this.remaining = participants;
	}

	async arrive(): Promise<void> {
		this.remaining -= 1;
		if (this.remaining < 0) {
			const failure = new Error(`${this.name} rendezvous used too many times`);
			this.opened.reject(failure);
			throw failure;
		}
		if (this.remaining === 0) this.opened.resolve();
		await waitForGate(this.opened, `${this.name} rendezvous`, this.timeoutMs);
	}
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() >= deadline)
			throw new Error("Timed out waiting for PostgreSQL lock observation");
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
}

interface ContractHarness {
	readonly schema: string;
	readonly descriptor: PostgresResourceDescriptor;
	readonly executor: PostgresExecutor;
	readonly adapter: ReturnType<typeof createPostgresSharingAdapter>;
	adapterFor(executor: PostgresExecutor): ReturnType<typeof createPostgresSharingAdapter>;
	query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values?: readonly SqlValue[],
	): Promise<SqlResult<TRow>>;
	seedResource(tenantId: string, resourceId: string, owner: ResourceRef): Promise<void>;
}

async function createHarness(
	input: { readonly fence?: (base: PostgresEligibilityFence) => PostgresEligibilityFence } = {},
): Promise<ContractHarness> {
	if (!testUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required for this contract");
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, CONTRACT_RUN_SUFFIX_LENGTH);
	const schema = `rb_contract_${suffix}`;
	openSessionScope(schema);
	const descriptor: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: concurrencySharingTablePrefix(suffix),
		resourceFromRow: (row) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {
				visibility: String(row.visibility),
			}),
	};
	const executor = new PostgresExecutor(testUrl, { schema });
	const role = await executor.query<{
		readonly can_connect_database: boolean;
		readonly can_create_database_schema: boolean;
		readonly can_create_database: boolean;
		readonly can_create_public: boolean;
		readonly can_create_role: boolean;
		readonly can_replicate: boolean;
		readonly can_bypass_rls: boolean;
		readonly can_create_temporary_tables: boolean;
		readonly can_use_public: boolean;
		readonly inherits_roles: boolean;
		readonly is_superuser: boolean;
	}>(
		`SELECT
  rolsuper AS is_superuser,
  rolcreatedb AS can_create_database,
  rolcreaterole AS can_create_role,
  rolreplication AS can_replicate,
  rolbypassrls AS can_bypass_rls,
  rolinherit AS inherits_roles,
  has_schema_privilege(current_user, 'public', 'USAGE') AS can_use_public,
  has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public,
  has_database_privilege(current_user, current_database(), 'CONNECT') AS can_connect_database,
  has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_database_schema,
  has_database_privilege(current_user, current_database(), 'TEMPORARY') AS can_create_temporary_tables
FROM pg_roles WHERE rolname = current_user`,
	);
	expect(role.rows).toEqual([
		{
			is_superuser: false,
			can_create_database: false,
			can_create_role: false,
			can_replicate: false,
			can_bypass_rls: false,
			inherits_roles: false,
			can_use_public: false,
			can_create_public: false,
			can_connect_database: true,
			can_create_database_schema: true,
			can_create_temporary_tables: false,
		},
	]);
	const otherDatabases = await executor.query<{
		readonly can_connect: boolean;
		readonly can_create: boolean;
		readonly can_create_temporary_tables: boolean;
		readonly name: string;
	}>(
		`SELECT
  datname AS name,
  has_database_privilege(current_user, datname, 'CONNECT') AS can_connect,
  has_database_privilege(current_user, datname, 'CREATE') AS can_create,
  has_database_privilege(current_user, datname, 'TEMPORARY') AS can_create_temporary_tables
FROM pg_database
WHERE datname <> current_database()
ORDER BY datname`,
	);
	expect(otherDatabases.rows.length).toBeGreaterThan(0);
	for (const database of otherDatabases.rows) {
		expect(database).toMatchObject({
			can_connect: false,
			can_create: false,
			can_create_temporary_tables: false,
		});
	}
	await executor.query(`CREATE SCHEMA ${sqlIdentifier(schema)}`);
	await executor.query(`
CREATE TABLE ${qualified(schema, "member")} (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE ${qualified(schema, "project")} (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
	for (const migration of createResourceSharingMigrations(descriptor)) {
		await executor.query(migration.sql);
	}
	const baseFence = createPostgresMembershipEligibilityFence({
		table: [schema, "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const fence = input.fence?.(baseFence) ?? baseFence;
	const adapterFor = (transactionExecutor: PostgresExecutor) =>
		createPostgresSharingAdapter({
			executor: transactionExecutor,
			resource: descriptor,
			lockEligibleSubjects: fence,
		});
	const seedResource = async (tenantId: string, resourceId: string, owner: ResourceRef) => {
		await executor.query(
			`INSERT INTO ${qualified(schema, "member")} (organization_id, user_id) VALUES ($1, $2)`,
			[tenantId, owner.id],
		);
		await executor.query(
			`INSERT INTO ${qualified(schema, "project")} (workspace_id, id, version, visibility) VALUES ($1, $2, 'v1', 'private')`,
			[tenantId, resourceId],
		);
		await executor.transaction({ isolationLevel: "serializable" }, (transaction) =>
			adapterFor(executor).initializeResourceInTransaction(transaction, {
				tenantId,
				resourceId,
				owner,
				actor: owner,
				occurredAt: now,
			}),
		);
	};
	return {
		schema,
		descriptor,
		executor,
		adapter: adapterFor(executor),
		adapterFor,
		query: executor.query.bind(executor),
		seedResource,
	};
}

function mutationRequest(input: {
	readonly tenantId?: string;
	readonly resourceId?: string;
	readonly expectedSharingRevision: string;
	readonly actor: ResourceRef;
	readonly subjects: readonly ResourceRef[];
	readonly mutation: ApplyMutationRequest["mutation"];
	readonly action: ApplyMutationRequest["audit"]["action"];
	readonly idempotencyKey: string;
	readonly auditId?: string;
}): ApplyMutationRequest {
	return {
		tenantId: input.tenantId ?? "tenant-a",
		resourceId: input.resourceId ?? "project-a",
		expectedResourceVersion: "v1",
		expectedSharingRevision: input.expectedSharingRevision,
		actor: input.actor,
		requiredEligibleSubjects: input.subjects,
		mutation: input.mutation,
		audit: {
			id: input.auditId ?? `audit-${input.idempotencyKey}`,
			tenantId: input.tenantId ?? "tenant-a",
			resourceType: "project",
			resourceId: input.resourceId ?? "project-a",
			actor: input.actor,
			action: input.action,
			occurredAt: now,
			idempotencyKey: input.idempotencyKey,
		},
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: `fingerprint-${input.idempotencyKey}`,
	};
}

afterEach(async () => {
	const ended = await endSessionScopes([...sessionScopes.values()].filter((scope) => !scope.ended));
	if (ended > 0) {
		console.warn(
			`PostgreSQL concurrency contract: ended ${ended} sessions a finished test left open`,
		);
	}
});

afterAll(async () => {
	// afterEach leaves nothing behind unless it failed or Bun cut it off at its own timeout.
	const ended = await endSessionScopes([...sessionScopes.values()]);
	sessionScopes.clear();
	if (ended > 0) console.warn(`PostgreSQL concurrency contract: ended ${ended} stray sessions`);
});

test("bounds generated identifiers for the real PostgreSQL concurrency harness", () => {
	const suffix = "a".repeat(CONTRACT_RUN_SUFFIX_LENGTH);
	const descriptor: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [`rb_contract_${suffix}`, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: concurrencySharingTablePrefix(suffix),
		resourceFromRow: (row) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {
				visibility: String(row.visibility),
			}),
	};
	const tables = sharingTables(descriptor);
	const generatedIdentifiers = [
		...Object.values(tables),
		`${tables.owner}_resource_key`,
		`${tables.owner}_subject_idx`,
		`${tables.member}_subject_idx`,
		`${tables.audit}_resource_idx`,
		...[tables.owner, tables.member, tables.invitation, tables.idempotency].map(
			(table) => `${table}_resource_fk`,
		),
	];
	expect(() => createResourceSharingMigrations(descriptor)).not.toThrow();
	expect(Math.max(...generatedIdentifiers.map((identifier) => identifier.length))).toBe(58);
	expect(generatedIdentifiers.every((identifier) => identifier.length <= 63)).toBe(true);
});

postgresDescribe("real PostgreSQL concurrency contract", () => {
	test("fences membership deletion with FOR SHARE and fails closed after revocation", async () => {
		const fenceLocked = deferred();
		const releaseFence = deferred();
		let fenceArmed = false;
		const harness = await createHarness({
			fence: (base) => async (input) => {
				const current = await base(input);
				if (fenceArmed && current) {
					fenceLocked.resolve();
					await waitForGate(releaseFence, "membership fence release", 5_000);
				}
				return current;
			},
		});
		const owner = ref("owner");
		const viewer = ref("viewer");
		await harness.seedResource("tenant-a", "project-a", owner);
		await harness.query(
			`INSERT INTO ${qualified(harness.schema, "member")} (organization_id, user_id) VALUES ($1, $2)`,
			["tenant-a", viewer.id],
		);
		await harness.seedResource("tenant-b", "project-a", ref("tenant-b-owner"));

		const grant = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, viewer],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			action: "member.granted",
			idempotencyKey: "grant-viewer",
		});
		// Initialization must exercise the real base fence, but only the grant mutation
		// participates in this test's delete-versus-FOR SHARE rendezvous.
		fenceArmed = true;
		const applying = harness.adapter.applyMutation(grant);
		void applying.catch((error) =>
			fenceLocked.reject(
				error instanceof Error
					? error
					: new Error("Membership fence mutation failed before locking"),
			),
		);
		await waitForGate(fenceLocked, "membership fence lock");

		const lockRows = await harness.query<{ readonly held: boolean }>(
			"SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND relation = $1::regclass AND mode = 'RowShareLock' AND granted) AS held",
			[`${harness.schema}.member`],
		);
		expect(lockRows.rows[0]?.held).toBe(true);
		const deletingClient = await connectClient(testUrl as string, harness.schema);
		let deleteFinished = false;
		const deleting = deletingClient
			.query(
				`DELETE FROM ${qualified(harness.schema, "member")} WHERE organization_id = $1 AND user_id = $2`,
				["tenant-a", viewer.id],
			)
			.then((result) => {
				deleteFinished = true;
				return result;
			});
		try {
			await waitFor(async () => {
				const activity = await harness.query<{ readonly blocked: boolean }>(
					"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND wait_event_type = 'Lock') AS blocked",
					[`DELETE FROM "${harness.schema}"."member"%`],
				);
				return activity.rows[0]?.blocked === true;
			});
			expect(deleteFinished).toBe(false);
			releaseFence.resolve();
			expect(await deleting).toMatchObject({ rowCount: 1 });
		} finally {
			releaseFence.resolve();
			await deleting.catch(() => undefined);
			await deletingClient.end();
		}

		expect(await applying).toEqual({ status: "applied", sharingRevision: "1" });
		expect(
			await harness.adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [viewer],
			}),
		).toBeUndefined();
		expect(
			await harness.adapter.readAccess({
				tenantId: "tenant-b",
				resourceId: "project-a",
				requiredEligibleSubjects: [ref("tenant-b-owner")],
			}),
		).toMatchObject({ tenantId: "tenant-b", memberships: [] });
		const persisted = await harness.query<{
			readonly audit_count: string;
			readonly key_count: string;
		}>(
			`SELECT
  (SELECT count(*) FROM ${sqlIdentifier(sharingTables(harness.descriptor).audit)} WHERE tenant_id = $1 AND resource_id = $2 AND action = 'member.granted') AS audit_count,
  (SELECT count(*) FROM ${sqlIdentifier(sharingTables(harness.descriptor).idempotency)} WHERE tenant_id = $1 AND resource_id = $2 AND idempotency_key = $3) AS key_count`,
			["tenant-a", "project-a", grant.idempotencyKey],
		);
		expect(persisted.rows[0]).toEqual({ audit_count: "1", key_count: "1" });
	}, 15_000);

	test("blocks a non-key UPDATE of an id-keyed member row while the membership fence holds it", async () => {
		const harness = await createHarness();
		// Better Auth's member table is keyed by a surrogate id; userId is not a key column, so a
		// FOR KEY SHARE lock would let a concurrent UPDATE reassign the row mid-mutation.
		const table = qualified(harness.schema, "id_member");
		await harness.query(
			`CREATE TABLE ${table} (id text PRIMARY KEY, organization_id text NOT NULL, user_id text NOT NULL)`,
		);
		await harness.query(`INSERT INTO ${table} VALUES ('m1', 'tenant-a', 'viewer')`);
		const fence = createPostgresMembershipEligibilityFence({
			table: [harness.schema, "id_member"],
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		});
		const fenced = deferred();
		const release = deferred();
		const holding = harness.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const eligible = await fence({
				executor: tx,
				tenantId: "tenant-a",
				subjects: [ref("viewer")],
			});
			fenced.resolve();
			await waitForGate(release, "member fence release", 5_000);
			const seen = await tx.query<{ readonly user_id: string }>(
				`SELECT user_id FROM ${table} WHERE id = 'm1'`,
			);
			return { eligible, seen: seen.rows[0]?.user_id };
		});
		void holding.catch((error) =>
			fenced.reject(error instanceof Error ? error : new Error("fence transaction failed")),
		);
		await waitForGate(fenced, "member fence lock");
		const updatingClient = await connectClient(testUrl as string, harness.schema);
		let updated = false;
		const updating = updatingClient
			.query(`UPDATE ${table} SET user_id = 'intruder' WHERE id = 'm1'`)
			.then((result) => {
				updated = true;
				return result;
			});
		try {
			await waitFor(async () => {
				const activity = await harness.query<{ readonly blocked: boolean }>(
					"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND wait_event_type = 'Lock') AS blocked",
					[`UPDATE "${harness.schema}"."id_member"%`],
				);
				return activity.rows[0]?.blocked === true;
			});
			expect(updated).toBe(false);
			release.resolve();
			expect(await holding).toEqual({ eligible: true, seen: "viewer" });
			expect(await updating).toMatchObject({ rowCount: 1 });
		} finally {
			release.resolve();
			await updating.catch(() => undefined);
			await updatingClient.end();
		}
	}, 15_000);

	test("permits one concurrent ownership transfer and preserves ownership, audit, and idempotency", async () => {
		const harness = await createHarness();
		const owner = ref("owner");
		const editor = ref("editor");
		const viewer = ref("viewer");
		await harness.seedResource("tenant-a", "project-a", owner);
		await harness.query(
			`INSERT INTO ${qualified(harness.schema, "member")} (organization_id, user_id) VALUES ($1, $2), ($1, $3)`,
			["tenant-a", editor.id, viewer.id],
		);
		const rendezvous = new Rendezvous("ownership transfer", 2);
		let firstA = true;
		let firstB = true;
		const transferA = harness.adapterFor(
			new PostgresExecutor(testUrl as string, {
				schema: harness.schema,
				afterBegin: async () => {
					if (firstA) {
						firstA = false;
						await rendezvous.arrive();
					}
				},
			}),
		);
		const transferB = harness.adapterFor(
			new PostgresExecutor(testUrl as string, {
				schema: harness.schema,
				afterBegin: async () => {
					if (firstB) {
						firstB = false;
						await rendezvous.arrive();
					}
				},
			}),
		);
		const first = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, editor],
			mutation: { kind: "transferOwnership", to: editor, formerOwnerRole: "viewer" },
			action: "ownership.transferred",
			idempotencyKey: "transfer-editor",
		});
		const second = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, viewer],
			mutation: { kind: "transferOwnership", to: viewer, formerOwnerRole: "viewer" },
			action: "ownership.transferred",
			idempotencyKey: "transfer-viewer",
		});
		const results = await Promise.all([
			transferA.applyMutation(first),
			transferB.applyMutation(second),
		]);
		expect(results.filter((result) => result.status === "applied")).toHaveLength(1);
		expect(results.filter((result) => result.status === "conflict")).toHaveLength(1);
		const snapshot = await harness.adapter.readAccess({
			tenantId: "tenant-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [owner],
		});
		if (!snapshot) throw new Error("Expected the transferred resource to remain accessible");
		expect(snapshot?.sharingRevision).toBe("1");
		expect([editor.id, viewer.id]).toContain(snapshot?.ownership.subject.id);
		expect(snapshot?.ownership.subject.id).not.toBe(owner.id);
		expect(snapshot?.memberships.filter((member) => member.subject.id === owner.id)).toHaveLength(
			1,
		);
		const winner = results[0]?.status === "applied" ? first : second;
		const winningAdapter = results[0]?.status === "applied" ? transferA : transferB;
		expect(await winningAdapter.applyMutation(winner)).toEqual({
			status: "already_applied",
			sharingRevision: "1",
		});
		const audit = await harness.query<{ readonly count: string }>(
			`SELECT count(*) FROM ${sqlIdentifier(sharingTables(harness.descriptor).audit)} WHERE tenant_id = $1 AND resource_id = $2 AND action = 'ownership.transferred'`,
			["tenant-a", "project-a"],
		);
		expect(audit.rows[0]?.count).toBe("1");
	}, 15_000);

	test("permits either invitation revoke or consume, then makes the winner replay-safe", async () => {
		const harness = await createHarness();
		const owner = ref("owner");
		const invitee = ref("invitee");
		await harness.seedResource("tenant-a", "project-a", owner);
		await harness.query(
			`INSERT INTO ${qualified(harness.schema, "member")} (organization_id, user_id) VALUES ($1, $2)`,
			["tenant-a", invitee.id],
		);
		const issued = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner],
			mutation: {
				kind: "issueInvitation",
				invitation: {
					id: "invite-1",
					recipient: { type: "subject", subject: invitee },
					role: "viewer",
					tokenDigest: "digest-invite-1",
					expiresAt: new Date(Date.now() + 86_400_000),
					createdAt: now,
					createdBy: owner,
				},
			},
			action: "invitation.issued",
			idempotencyKey: "issue-invite-1",
		});
		expect(await harness.adapter.applyMutation(issued)).toEqual({
			status: "applied",
			sharingRevision: "1",
		});
		const rendezvous = new Rendezvous("invitation revoke/consume", 2);
		let firstConsume = true;
		let firstRevoke = true;
		const consumeAdapter = harness.adapterFor(
			new PostgresExecutor(testUrl as string, {
				schema: harness.schema,
				afterBegin: async () => {
					if (firstConsume) {
						firstConsume = false;
						await rendezvous.arrive();
					}
				},
			}),
		);
		const revokeAdapter = harness.adapterFor(
			new PostgresExecutor(testUrl as string, {
				schema: harness.schema,
				afterBegin: async () => {
					if (firstRevoke) {
						firstRevoke = false;
						await rendezvous.arrive();
					}
				},
			}),
		);
		const consume = mutationRequest({
			expectedSharingRevision: "1",
			actor: invitee,
			subjects: [invitee],
			mutation: {
				kind: "consumeInvitation",
				invitationId: "invite-1",
				tokenDigest: "digest-invite-1",
				subject: invitee,
				recipient: { type: "subject", subject: invitee },
				consumedAt: now,
			},
			action: "invitation.consumed",
			idempotencyKey: "consume-invite-1",
		});
		const revoke = mutationRequest({
			expectedSharingRevision: "1",
			actor: owner,
			subjects: [owner],
			mutation: {
				kind: "revokeInvitation",
				invitationId: "invite-1",
				revokedAt: now,
				revokedBy: owner,
			},
			action: "invitation.revoked",
			idempotencyKey: "revoke-invite-1",
		});
		const results = await Promise.all([
			consumeAdapter.applyMutation(consume),
			revokeAdapter.applyMutation(revoke),
		]);
		expect(results.filter((result) => result.status === "applied")).toHaveLength(1);
		expect(results.filter((result) => result.status === "conflict")).toHaveLength(1);
		const invitation = await harness.adapter.readInvitation({
			tenantId: "tenant-a",
			resourceId: "project-a",
			invitationId: "invite-1",
		});
		expect(Boolean(invitation?.consumedAt)).not.toBe(Boolean(invitation?.revokedAt));
		const consumeWon = results[0]?.status === "applied";
		const winner = consumeWon ? consume : revoke;
		const winningAdapter = consumeWon ? consumeAdapter : revokeAdapter;
		expect(await winningAdapter.applyMutation(winner)).toEqual({
			status: "already_applied",
			sharingRevision: "2",
		});
		const memberships = await harness.query<{ readonly subject_id: string }>(
			`SELECT subject_id FROM ${sqlIdentifier(sharingTables(harness.descriptor).member)} WHERE tenant_id = $1 AND resource_id = $2`,
			["tenant-a", "project-a"],
		);
		expect(memberships.rows.map((row) => row.subject_id)).toEqual(consumeWon ? [invitee.id] : []);
		const audit = await harness.query<{ readonly count: string }>(
			`SELECT count(*) FROM ${sqlIdentifier(sharingTables(harness.descriptor).audit)} WHERE tenant_id = $1 AND resource_id = $2 AND action IN ('invitation.consumed', 'invitation.revoked')`,
			["tenant-a", "project-a"],
		);
		expect(audit.rows[0]?.count).toBe("1");
	}, 15_000);

	test("retries real serialization failures and deadlocks from independent PostgreSQL sessions", async () => {
		const harness = await createHarness();
		await harness.query(`
CREATE TABLE ${qualified(harness.schema, "retry_counter")} (id integer PRIMARY KEY, value integer NOT NULL);
INSERT INTO ${qualified(harness.schema, "retry_counter")} (id, value) VALUES (1, 0);
CREATE TABLE ${qualified(harness.schema, "deadlock_counter")} (id integer PRIMARY KEY, value integer NOT NULL);
INSERT INTO ${qualified(harness.schema, "deadlock_counter")} (id, value) VALUES (1, 0), (2, 0);`);
		const serialGate = new Rendezvous("serialization retry", 2);
		let serialAttemptsA = 0;
		let serialAttemptsB = 0;
		const increment = async (executor: PostgresExecutor, attempt: () => number) =>
			withSerializableRetry(
				executor,
				async (transaction) => {
					const currentAttempt = attempt();
					const current = await transaction.query<{ readonly value: number }>(
						`SELECT value FROM ${qualified(harness.schema, "retry_counter")} WHERE id = 1`,
					);
					if (currentAttempt === 1) await serialGate.arrive();
					await transaction.query(
						`UPDATE ${qualified(harness.schema, "retry_counter")} SET value = $1 WHERE id = 1`,
						[(current.rows[0]?.value ?? 0) + 1],
					);
				},
				{ attempts: 3 },
			);
		await Promise.all([
			increment(
				new PostgresExecutor(testUrl as string, { schema: harness.schema }),
				() => ++serialAttemptsA,
			),
			increment(
				new PostgresExecutor(testUrl as string, { schema: harness.schema }),
				() => ++serialAttemptsB,
			),
		]);
		expect(Math.max(serialAttemptsA, serialAttemptsB)).toBeGreaterThan(1);
		expect(
			await harness.query<{ readonly value: number }>(
				`SELECT value FROM ${qualified(harness.schema, "retry_counter")} WHERE id = 1`,
			),
		).toMatchObject({ rows: [{ value: 2 }] });

		const deadlockGate = new Rendezvous("deadlock retry", 2);
		let deadlockAttemptsA = 0;
		let deadlockAttemptsB = 0;
		const lockBoth = async (
			executor: PostgresExecutor,
			first: number,
			second: number,
			attempt: () => number,
		) =>
			withSerializableRetry(
				executor,
				async (transaction) => {
					const currentAttempt = attempt();
					await transaction.query(
						`UPDATE ${qualified(harness.schema, "deadlock_counter")} SET value = value + 1 WHERE id = $1`,
						[first],
					);
					if (currentAttempt === 1) await deadlockGate.arrive();
					await transaction.query(
						`UPDATE ${qualified(harness.schema, "deadlock_counter")} SET value = value + 1 WHERE id = $1`,
						[second],
					);
				},
				{ attempts: 3 },
			);
		await Promise.all([
			lockBoth(
				new PostgresExecutor(testUrl as string, { schema: harness.schema }),
				1,
				2,
				() => ++deadlockAttemptsA,
			),
			lockBoth(
				new PostgresExecutor(testUrl as string, { schema: harness.schema }),
				2,
				1,
				() => ++deadlockAttemptsB,
			),
		]);
		expect(Math.max(deadlockAttemptsA, deadlockAttemptsB)).toBeGreaterThan(1);
		expect(
			await harness.query<{ readonly id: number; readonly value: number }>(
				`SELECT id, value FROM ${qualified(harness.schema, "deadlock_counter")} ORDER BY id`,
			),
		).toMatchObject({
			rows: [
				{ id: 1, value: 2 },
				{ id: 2, value: 2 },
			],
		});
	}, 25_000);

	describe("per-step migration runner", () => {
		let harness: ContractHarness;

		beforeEach(async () => {
			harness = await createHarness();
			// Two upgrades to make: an earlier step on the lifecycle table, a later one on the
			// member table, which a long-running reader will keep busy.
			const tables = sharingTables(harness.descriptor);
			await harness.query(`
ALTER TABLE ${qualified(harness.schema, tables.lifecycle)} DROP COLUMN expected_sharing_revision;
ALTER TABLE ${qualified(harness.schema, tables.member)} DROP COLUMN expires_at;`);
		}, 30_000);

		const hasColumn = async (table: string, column: string) =>
			(
				await harness.query<{ readonly present: boolean }>(
					"SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = $1::regclass AND attname = $2 AND NOT attisdropped) AS present",
					[qualified(harness.schema, table), column],
				)
			).rows[0]?.present === true;

		test("releases each step's lock at its own commit and retries a step whose table is busy", async () => {
			const tables = sharingTables(harness.descriptor);
			const reader = await connectClient(testUrl as string, harness.schema);
			const writer = await connectClient(testUrl as string, harness.schema);
			try {
				await reader.query("BEGIN");
				// ACCESS SHARE from an open read blocks the member table's ALTER.
				await reader.query(`SELECT count(*) FROM ${qualified(harness.schema, tables.member)}`);
				const running = applyPostgresMigrations(
					harness.executor,
					createResourceSharingMigrations(harness.descriptor),
					{ lockTimeoutMs: 200, attempts: 20, backoffMs: () => 100 },
				);
				// The lifecycle step commits before the runner reaches the busy member table.
				for (let attempt = 0; !(await hasColumn(tables.lifecycle, "expected_sharing_revision"));) {
					attempt += 1;
					if (attempt > 200) throw new Error("the lifecycle step never committed");
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				// While the runner waits on the member table, the lifecycle table is not locked: a
				// single-transaction runner would still hold ACCESS EXCLUSIVE on it.
				await writer.query("SET statement_timeout = '3s'");
				await writer.query(
					`INSERT INTO ${qualified(harness.schema, tables.lifecycle)} (tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, occurred_at)
VALUES ('workspace-a', 'project-a', 'delete', 'during-migration', 'fingerprint', now())`,
				);
				expect(await hasColumn(tables.member, "expires_at")).toBe(false);
				await reader.query("ROLLBACK");
				await running;
				expect(await hasColumn(tables.member, "expires_at")).toBe(true);
			} finally {
				await reader.query("ROLLBACK").catch(() => undefined);
				await Promise.all([reader.end(), writer.end()]);
			}
		}, 30_000);

		test("stops at a step whose table stays busy, keeping the steps before it, and resumes on the next run", async () => {
			const tables = sharingTables(harness.descriptor);
			const reader = await connectClient(testUrl as string, harness.schema);
			const steps = createResourceSharingMigrations(harness.descriptor);
			try {
				await reader.query("BEGIN");
				await reader.query(`SELECT count(*) FROM ${qualified(harness.schema, tables.member)}`);
				const started = Date.now();
				const failure = await applyPostgresMigrations(harness.executor, steps, {
					lockTimeoutMs: 200,
					attempts: 2,
					backoffMs: () => 0,
				}).catch((error) => error);
				expect(failure).toBeInstanceOf(PostgresMigrationError);
				expect(failure).toMatchObject({ attempts: 2, sqlState: "55P03" });
				expect(failure.step).toEndWith(":membership-expiry-columns");
				// Two bounded waits, not an unbounded queue behind the reader.
				expect(Date.now() - started).toBeLessThan(15_000);
				expect(await hasColumn(tables.lifecycle, "expected_sharing_revision")).toBe(true);
				expect(await hasColumn(tables.member, "expires_at")).toBe(false);
				await reader.query("ROLLBACK");
				await applyPostgresMigrations(harness.executor, steps, { lockTimeoutMs: 200 });
				expect(await hasColumn(tables.member, "expires_at")).toBe(true);
			} finally {
				await reader.query("ROLLBACK").catch(() => undefined);
				await reader.end();
			}
		}, 30_000);
	});

	describe("lifecycle fingerprint upgrade", () => {
		let harness: ContractHarness;

		beforeEach(async () => {
			harness = await createHarness();
			// The legacy state the upgrade exists for: a nullable fingerprint column.
			const lifecycle = qualified(harness.schema, sharingTables(harness.descriptor).lifecycle);
			await harness.query(
				`ALTER TABLE ${lifecycle} ALTER COLUMN idempotency_fingerprint DROP NOT NULL`,
			);
		}, 30_000);

		test("backfills a NULL that an older release's writer commits while the upgrade waits", async () => {
			const lifecycle = qualified(harness.schema, sharingTables(harness.descriptor).lifecycle);
			const step = createResourceSharingMigrations(harness.descriptor).find((migration) =>
				migration.name.endsWith(":lifecycle-idempotency-fingerprint"),
			);
			if (!step) throw new Error("missing lifecycle-idempotency-fingerprint migration");
			const writer = await connectClient(testUrl as string, harness.schema);
			const migrator = await connectClient(testUrl as string, harness.schema);
			try {
				const migratorPid = (
					await migrator.query<{ readonly pid: number }>("SELECT pg_backend_pid() AS pid")
				).rows[0]?.pid;
				// An older release inserts without the fingerprint and has not committed yet.
				await writer.query("BEGIN");
				await writer.query(
					`INSERT INTO ${lifecycle} (tenant_id, resource_id, operation, idempotency_key, occurred_at)
VALUES ('workspace-a', 'project-legacy', 'delete', 'legacy-key', now())`,
				);
				const upgrading = migrator.query(step.sql);
				// Wait until the upgrade is queued behind the writer, then let the writer commit.
				for (let attempt = 0; ; attempt += 1) {
					const waiting = await harness.query<{ readonly waiting: boolean }>(
						"SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted) AS waiting",
						[migratorPid ?? -1],
					);
					if (waiting.rows[0]?.waiting === true) break;
					if (attempt >= 200) throw new Error("the upgrade never waited for the writer");
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				await writer.query("COMMIT");
				await upgrading;
				expect(
					await harness.query<{ readonly fingerprint: string; readonly not_null: boolean }>(
						`SELECT idempotency_fingerprint AS fingerprint,
  (SELECT attnotnull FROM pg_attribute WHERE attrelid = $1::regclass AND attname = 'idempotency_fingerprint') AS not_null
FROM ${lifecycle} WHERE idempotency_key = 'legacy-key'`,
						[lifecycle],
					),
				).toMatchObject({ rows: [{ fingerprint: "legacy:legacy-key", not_null: true }] });
			} finally {
				await writer.query("ROLLBACK").catch(() => undefined);
				await Promise.all([writer.end(), migrator.end()]);
			}
		}, 30_000);
	});

	describe("recipient-check probe", () => {
		let harness: ContractHarness;

		beforeEach(async () => {
			// Provisioning has its own deadline so its cost cannot consume the lock-wait test's
			// budget. The measured five-second wait and its upper bound remain unchanged.
			harness = await createHarness();
			const tables = sharingTables(harness.descriptor);
			const invitation = qualified(harness.schema, tables.invitation);
			// An equivalent constraint that deparses differently misses the catalog fast path,
			// forcing the probe, which needs ACCESS EXCLUSIVE on the table.
			await harness.query(`
ALTER TABLE ${invitation} DROP CONSTRAINT ${sqlIdentifier(`${tables.invitation}_check`)};
ALTER TABLE ${invitation} ADD CONSTRAINT reordered_recipient_check CHECK (
  (recipient_subject_id IS NULL AND recipient_subject_type IS NULL AND recipient_email IS NOT NULL)
  OR (recipient_subject_id IS NOT NULL AND recipient_subject_type IS NOT NULL AND recipient_email IS NULL)
)`);
		}, 30_000);

		test("bounds the recipient-check probe's lock wait on a busy invitation table and leaves lock_timeout intact", async () => {
			const tables = sharingTables(harness.descriptor);
			const invitation = qualified(harness.schema, tables.invitation);
			const validation = createResourceSharingMigrations(harness.descriptor).find((migration) =>
				migration.name.endsWith(":existing-schema-validation"),
			);
			if (!validation) throw new Error("missing existing-schema-validation migration");
			const reader = await connectClient(testUrl as string, harness.schema);
			const migrator = await connectClient(testUrl as string, harness.schema);
			try {
				// A session-level value distinct from the default proves the probe's local override
				// never leaks into the migrator's session.
				await migrator.query("SET lock_timeout = '17min'");
				await reader.query("BEGIN");
				// ACCESS SHARE from an open read blocks ADD CONSTRAINT until the reader finishes.
				await reader.query(`SELECT count(*) FROM ${invitation}`);
				const started = Date.now();
				const busy = await rejectionOf(migrator.query(validation.sql));
				const waited = Date.now() - started;
				expect(busy.message).toContain(
					`${tables.invitation} is busy; could not verify its recipient check constraint within 5s`,
				);
				expect(waited).toBeGreaterThanOrEqual(4_500);
				expect(waited).toBeLessThan(20_000);
				await reader.query("ROLLBACK");
				expect(
					await migrator.query<{ readonly lock_timeout: string }>("SHOW lock_timeout"),
				).toMatchObject({ rows: [{ lock_timeout: "17min" }] });
				// With the table free, the probe runs, finds no textual match, and is removed again.
				expect((await rejectionOf(migrator.query(validation.sql))).message).toContain(
					`${tables.invitation} is missing its required recipient check constraint`,
				);
				expect(
					await migrator.query<{ readonly lock_timeout: string }>("SHOW lock_timeout"),
				).toMatchObject({ rows: [{ lock_timeout: "17min" }] });
				expect(
					await harness.query<{ readonly conname: string }>(
						`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c' ORDER BY conname`,
						[invitation],
					),
				).toMatchObject({ rows: [{ conname: "reordered_recipient_check" }] });
			} finally {
				await reader.query("ROLLBACK").catch(() => undefined);
				await Promise.all([reader.end(), migrator.end()]);
			}
		}, 30_000);
	});
});
