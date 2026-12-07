import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import type { ApplyMutationRequest } from "@rolebook/sharing";
import {
	asSerializablePostgresTransaction,
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createPostgresWorkspaceRoleAuthorizationFactFence,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";

import { postgresTestUrl as testUrl } from "./postgres-gate.js";

const postgresTest = testUrl ? test : test.skip;
const ROLE_FENCE_SUFFIX_LENGTH = 12;

type RawSqlResult = readonly SqlRow[] & { readonly count?: unknown };

interface BunSql {
	unsafe(query: string, values?: readonly SqlValue[]): Promise<RawSqlResult>;
	begin<T>(operation: (transaction: BunSql) => Promise<T>): Promise<T>;
	close(): void;
}

function sqlIdentifier(identifier: string): string {
	if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error("Unsafe test identifier");
	return `"${identifier}"`;
}

function qualified(schema: string, table: string): string {
	return `${sqlIdentifier(schema)}.${sqlIdentifier(table)}`;
}

function rowCount(rows: RawSqlResult): number {
	return typeof rows.count === "number" ? rows.count : rows.length;
}

function executorFor(sql: BunSql): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			query: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const rows = (await sql.unsafe(query, values)) as RawSqlResult & readonly TRow[];
			return { rows, rowCount: rowCount(rows) };
		},
		async transaction(_options, operation) {
			return sql.begin(async (transaction) => {
				await transaction.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				return operation(asSerializablePostgresTransaction(executorFor(transaction)));
			});
		},
	};
}

async function waitForLock(check: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for PostgreSQL lock contention");
		await Bun.sleep(10);
	}
}

/**
 * Resolves with `signal`; rejects as soon as any watched transaction settles first (with its own
 * error, or a named one when it finished too early). Later settlements are ignored, not unhandled.
 */
function beforeAnyOf<T>(
	signal: Promise<T>,
	watched: readonly (readonly [Promise<unknown>, string])[],
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		signal.then(resolve, reject);
		for (const [promise, label] of watched) {
			promise.then(() => reject(new Error(`${label} finished too early`)), reject);
		}
	});
}

/** `promise`, or a rejection naming `what` once `timeoutMs` passes first. */
async function within<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Timed out after ${timeoutMs} ms: ${what}`)),
			timeoutMs,
		);
	});
	try {
		return await Promise.race([promise, expired]);
	} finally {
		clearTimeout(timer);
	}
}

async function assertRestrictedContractRole(sql: BunSql): Promise<void> {
	const role = await sql.unsafe(`SELECT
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
FROM pg_roles WHERE rolname = current_user`);
	expect([...role]).toEqual([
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
	const otherDatabases = await sql.unsafe(`SELECT
  datname AS name,
  has_database_privilege(current_user, datname, 'CONNECT') AS can_connect,
  has_database_privilege(current_user, datname, 'CREATE') AS can_create,
  has_database_privilege(current_user, datname, 'TEMPORARY') AS can_create_temporary_tables
FROM pg_database
WHERE datname <> current_database()
ORDER BY datname`);
	expect(otherDatabases.length).toBeGreaterThan(0);
	for (const database of otherDatabases) {
		expect(database).toMatchObject({
			can_connect: false,
			can_create: false,
			can_create_temporary_tables: false,
		});
	}
}

postgresTest(
	"real PostgreSQL adapter linearizes mapped-role demotion around the authorization fact lock",
	async () => {
		const primary = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const concurrent = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const observer = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, ROLE_FENCE_SUFFIX_LENGTH);
		const schema = `rb_rf_${suffix}`;
		const resourceType = `rolefence${suffix}`;
		const resourceTable = "project";
		const memberTable = "member";
		const resource = {
			resourceType,
			table: [schema, resourceTable] as const,
			sharingTablePrefix: `rb_rf_${suffix}`,
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type: resourceType, id: String(row.id) }, [], {}),
		} as const;
		const fact = {
			type: "test.workspace-role.v1",
			tenantId: "workspace-a",
			subject: { type: "user", id: "admin" },
			values: { memberId: "member-admin", role: "admin" },
		} as const;
		let releaseMutation: (() => void) | undefined;
		let pendingMutation: Promise<unknown> | undefined;
		let pendingDemotion: Promise<unknown> | undefined;
		let hasBodyFailure = false;
		let bodyFailure: unknown;
		let hasCleanupFailure = false;
		let cleanupFailure: unknown;
		const makeRequest = (idempotencyKey: string): ApplyMutationRequest => ({
			tenantId: "workspace-a",
			resourceId: "project-a",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor: fact.subject,
			requiredEligibleSubjects: [fact.subject, { type: "user", id: "viewer" }],
			requiredAuthorizationFacts: [fact],
			mutation: { kind: "grantRole", subject: { type: "user", id: "viewer" }, role: "viewer" },
			audit: {
				id: `audit-${idempotencyKey}`,
				tenantId: "workspace-a",
				resourceType,
				resourceId: "project-a",
				actor: fact.subject,
				action: "member.granted",
				subject: { type: "user", id: "viewer" },
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				idempotencyKey,
			},
			idempotencyKey,
			idempotencyFingerprint: `fingerprint-${idempotencyKey}`,
		});
		try {
			await assertRestrictedContractRole(primary);
			await primary.unsafe(`CREATE SCHEMA ${sqlIdentifier(schema)}`);
			await primary.unsafe(`SET search_path TO ${sqlIdentifier(schema)}, pg_catalog`);
			await concurrent.unsafe(`SET search_path TO ${sqlIdentifier(schema)}, pg_catalog`);
			await primary.unsafe(`CREATE TABLE ${qualified(schema, resourceTable)} (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`);
			await primary.unsafe(`CREATE TABLE ${qualified(schema, memberTable)} (
  id text NOT NULL,
  organization_id text NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
)`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await primary.unsafe(migration.sql);
			}
			await primary.unsafe(
				`INSERT INTO ${qualified(schema, memberTable)} (id, organization_id, user_id, role) VALUES
($1, $2, $3, $4), ($5, $2, $6, $7)`,
				["member-admin", "workspace-a", "admin", "admin", "member-viewer", "viewer", "viewer"],
			);
			await primary.unsafe(
				`INSERT INTO ${qualified(schema, resourceTable)} (workspace_id, id, version) VALUES ($1, $2, $3)`,
				["workspace-a", "project-a", "v1"],
			);
			const roleFence = createPostgresWorkspaceRoleAuthorizationFactFence({
				table: [schema, memberTable],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
				memberIdColumn: "id",
				roleColumn: "role",
				factType: fact.type,
			});
			const lockEligibleSubjects = createPostgresMembershipEligibilityFence({
				table: [schema, memberTable],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const initialize = createPostgresSharingAdapter({
				executor: executorFor(primary),
				resource,
				lockEligibleSubjects,
				revalidateAuthorizationFacts: roleFence,
			});
			await expect(
				initialize.initializeResource({
					tenantId: "workspace-a",
					resourceId: "project-a",
					owner: fact.subject,
					actor: fact.subject,
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				}),
			).resolves.toBe("applied");

			// Demotion commits first: the adapter transports the stale fact and rejects the mutation.
			await concurrent.unsafe(
				`UPDATE ${qualified(schema, memberTable)} SET role = $1 WHERE organization_id = $2 AND user_id = $3`,
				["member", "workspace-a", "admin"],
			);
			await expect(initialize.applyMutation(makeRequest("demotion-first"))).resolves.toEqual({
				status: "invalid",
				reason: "identity_ineligible",
			});

			await primary.unsafe(
				`UPDATE ${qualified(schema, memberTable)} SET role = $1 WHERE organization_id = $2 AND user_id = $3`,
				["admin", "workspace-a", "admin"],
			);
			const mutationMayCommit = new Promise<void>((resolve) => {
				releaseMutation = resolve;
			});
			let signalFactLock: (() => void) | undefined;
			const factLocked = new Promise<void>((resolve) => {
				signalFactLock = resolve;
			});
			const lockedAdapter = createPostgresSharingAdapter({
				executor: executorFor(primary),
				resource,
				lockEligibleSubjects,
				revalidateAuthorizationFacts: async (input) => {
					const current = await roleFence(input);
					signalFactLock?.();
					await mutationMayCommit;
					return current;
				},
			});
			const mutation = lockedAdapter.applyMutation(makeRequest("mutation-first"));
			pendingMutation = mutation;
			await factLocked;
			const processIdRows = await concurrent.unsafe("SELECT pg_backend_pid() AS process_id");
			const processId = Number(processIdRows[0]?.process_id);
			expect(Number.isInteger(processId)).toBe(true);
			let demotionFinished = false;
			const demotion = concurrent
				.unsafe(
					`UPDATE ${qualified(schema, memberTable)} SET role = $1 WHERE organization_id = $2 AND user_id = $3`,
					["member", "workspace-a", "admin"],
				)
				.then(() => {
					demotionFinished = true;
				});
			pendingDemotion = demotion;
			await waitForLock(async () => {
				const rows = await observer.unsafe(
					"SELECT wait_event_type = 'Lock' AS blocked FROM pg_stat_activity WHERE pid = $1",
					[processId],
				);
				return rows[0]?.blocked === true;
			});
			expect(demotionFinished).toBe(false);
			releaseMutation?.();
			await expect(mutation).resolves.toEqual({ status: "applied", sharingRevision: "1" });
			await demotion;
			expect(demotionFinished).toBe(true);
		} catch (error) {
			hasBodyFailure = true;
			bodyFailure = error;
		} finally {
			releaseMutation?.();
			await Promise.allSettled(
				[pendingMutation, pendingDemotion].filter(
					(pending): pending is Promise<unknown> => pending !== undefined,
				),
			);
			const cleanup = async (operation: () => Promise<unknown>) => {
				try {
					await operation();
				} catch (error) {
					if (!hasCleanupFailure) {
						hasCleanupFailure = true;
						cleanupFailure = error;
					}
				}
			};
			await cleanup(() => primary.unsafe(`DROP SCHEMA IF EXISTS ${sqlIdentifier(schema)} CASCADE`));
			await cleanup(() => Promise.all([primary.close(), concurrent.close(), observer.close()]));
		}
		if (hasBodyFailure) throw bodyFailure;
		if (hasCleanupFailure) throw cleanupFailure;
	},
	15_000,
);

postgresTest(
	"real PostgreSQL mapped-role grant and a parallel read-only fence transaction share the member row lock without deadlock, then a demotion waits for the fact fence",
	async () => {
		// `writer` runs the mapped-role grant, `reader` the parallel read-only fence transaction (and
		// later the lone fact-fence holder), `demoter` the role UPDATE, and `observer` watches locks.
		const writer = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const reader = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const demoter = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const observer = new Bun.SQL({ url: testUrl, max: 1 }) as unknown as BunSql;
		const connections = [writer, reader, demoter, observer];
		const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, ROLE_FENCE_SUFFIX_LENGTH);
		const schema = `rb_rs_${suffix}`;
		const sharingTablePrefix = `rb_rs_${suffix}`;
		const resourceType = `rolefence${suffix}`;
		const resource = {
			resourceType,
			table: [schema, "project"] as const,
			sharingTablePrefix,
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type: resourceType, id: String(row.id) }, [], {}),
		} as const;
		const actor = { type: "user", id: "admin" } as const;
		const fact = {
			type: "test.workspace-role.v1",
			tenantId: "workspace-a",
			subject: actor,
			values: { memberId: "member-admin", role: "admin" },
		} as const;
		const makeRequest = (resourceId: string): ApplyMutationRequest => ({
			tenantId: "workspace-a",
			resourceId,
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor,
			requiredEligibleSubjects: [actor, { type: "user", id: "viewer" }],
			requiredAuthorizationFacts: [fact],
			mutation: { kind: "grantRole", subject: { type: "user", id: "viewer" }, role: "viewer" },
			audit: {
				id: `audit-${resourceId}`,
				tenantId: "workspace-a",
				resourceType,
				resourceId,
				actor,
				action: "member.granted",
				subject: { type: "user", id: "viewer" },
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				idempotencyKey: `grant-${resourceId}`,
			},
			idempotencyKey: `grant-${resourceId}`,
			idempotencyFingerprint: `fingerprint-${resourceId}`,
		});
		let release: (() => void) | undefined;
		let releaseHolder: (() => void) | undefined;
		const pending: Promise<unknown>[] = [];
		let hasBodyFailure = false;
		let bodyFailure: unknown;
		let hasCleanupFailure = false;
		let cleanupFailure: unknown;
		let schemaCreated = false;
		// Every relation this test may have created, wherever it landed, by name.
		const strayRelations = async (outside: string | null) =>
			observer.unsafe(
				`SELECT n.nspname AS schema_name, c.relname AS relation_name FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE left(c.relname, $1) = $2 AND ($3::text IS NULL OR n.nspname <> $3::text)`,
				[sharingTablePrefix.length, sharingTablePrefix, outside],
			);
		try {
			// The CI-style restricted role: no superuser, no CREATE on public, CREATE on the database.
			await assertRestrictedContractRole(writer);
			const roles = await Promise.all(
				connections.map(async (sql) => (await sql.unsafe("SELECT current_user AS name"))[0]?.name),
			);
			expect(new Set(roles).size).toBe(1);
			await writer.unsafe(`CREATE SCHEMA ${sqlIdentifier(schema)}`);
			schemaCreated = true;
			// Unqualified DDL and adapter SQL resolve to the private schema on every connection, never
			// to public, even on an account that could write there. Waits are bounded server-side too.
			for (const sql of connections) {
				await sql.unsafe(`SET search_path TO ${sqlIdentifier(schema)}, pg_catalog`);
				await sql.unsafe("SET lock_timeout = '10s'");
				expect((await sql.unsafe("SELECT current_schema() AS name"))[0]?.name).toBe(schema);
			}
			await writer.unsafe(`CREATE TABLE ${qualified(schema, "project")} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id)
)`);
			await writer.unsafe(`CREATE TABLE ${qualified(schema, "member")} (
  id text NOT NULL, organization_id text NOT NULL, user_id text NOT NULL, role text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
)`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await writer.unsafe(migration.sql);
			}
			// The sharing tables exist, and only in the private schema.
			expect([...(await strayRelations(null))].length).toBeGreaterThan(0);
			expect([...(await strayRelations(schema))]).toEqual([]);
			await writer.unsafe(
				`INSERT INTO ${qualified(schema, "member")} (id, organization_id, user_id, role) VALUES
($1, $2, $3, $4), ($5, $2, $6, $7)`,
				["member-admin", "workspace-a", "admin", "admin", "member-viewer", "viewer", "viewer"],
			);
			await writer.unsafe(
				`INSERT INTO ${qualified(schema, "project")} (workspace_id, id, version) VALUES ($1, $2, $3)`,
				["workspace-a", "project-a", "v1"],
			);
			const roleFence = createPostgresWorkspaceRoleAuthorizationFactFence({
				table: [schema, "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
				memberIdColumn: "id",
				roleColumn: "role",
				factType: fact.type,
			});
			const lockEligibleSubjects = createPostgresMembershipEligibilityFence({
				table: [schema, "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			await expect(
				createPostgresSharingAdapter({
					executor: executorFor(writer),
					resource,
					lockEligibleSubjects,
					revalidateAuthorizationFacts: roleFence,
				}).initializeResource({
					tenantId: "workspace-a",
					resourceId: "project-a",
					owner: actor,
					actor,
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				}),
			).resolves.toBe("applied");

			// The writer's grant and a parallel read-only transaction running the same fences for the
			// same actor (writing nothing, so SSI has no write skew to report between them) both hold
			// the eligibility fence's FOR SHARE on the member row before either runs the fact fence.
			// Each then revalidates while the other still holds its share lock. The former FOR UPDATE
			// upgrade made each wait on the other's share lock: a deadlock.
			const mayCommit = new Promise<void>((resolve) => {
				release = resolve;
			});
			const bothEligible = Promise.withResolvers<undefined>();
			const bothFenced = Promise.withResolvers<undefined>();
			let eligible = 0;
			let fenced = 0;
			const fenceTogether: typeof roleFence = async (input) => {
				if (++eligible === 2) bothEligible.resolve(undefined);
				await bothEligible.promise;
				const current = await roleFence(input);
				if (++fenced === 2) bothFenced.resolve(undefined);
				await mayCommit;
				return current;
			};
			const grant = createPostgresSharingAdapter({
				executor: executorFor(writer),
				resource,
				lockEligibleSubjects,
				revalidateAuthorizationFacts: fenceTogether,
			}).applyMutation(makeRequest("project-a"));
			const parallelReader = executorFor(reader).transaction(
				{ isolationLevel: "serializable" },
				async (executor) => {
					const input = { executor, tenantId: "workspace-a" } as const;
					if (!(await lockEligibleSubjects({ ...input, subjects: [actor] }))) return false;
					return fenceTogether({ ...input, facts: [fact] });
				},
			);
			pending.push(grant, parallelReader);
			// A failure in either transaction ends the wait instead of the timeout.
			await within(
				beforeAnyOf(bothFenced.promise, [
					[grant, "the writer's grant (before both fact fences)"],
					[parallelReader, "the parallel reader (before both fact fences)"],
				]),
				5_000,
				"a compatible fact fence waited on the other transaction's share lock",
			);
			release?.();
			await expect(within(parallelReader, 5_000, "parallel reader commit")).resolves.toBe(true);
			await expect(within(grant, 5_000, "writer grant commit")).resolves.toEqual({
				status: "applied",
				sharingRevision: "1",
			});

			// Demotion: the fact fence's share lock, held alone, still blocks a role UPDATE until the
			// holder commits.
			const holderMayCommit = Promise.withResolvers<undefined>();
			releaseHolder = () => holderMayCommit.resolve(undefined);
			const holderFenced = Promise.withResolvers<undefined>();
			const holder = executorFor(reader).transaction(
				{ isolationLevel: "serializable" },
				async (executor) => {
					const current = await roleFence({ executor, tenantId: "workspace-a", facts: [fact] });
					holderFenced.resolve(undefined);
					await holderMayCommit.promise;
					return current;
				},
			);
			pending.push(holder);
			await within(
				beforeAnyOf(holderFenced.promise, [[holder, "the fact-fence holder (before its fence)"]]),
				5_000,
				"lone fact-fence holder",
			);
			const demoterPid = Number(
				(await demoter.unsafe("SELECT pg_backend_pid() AS process_id"))[0]?.process_id,
			);
			expect(Number.isInteger(demoterPid)).toBe(true);
			let demoted = false;
			const demotion = demoter
				.unsafe(
					`UPDATE ${qualified(schema, "member")} SET role = $1 WHERE organization_id = $2 AND user_id = $3`,
					["member", "workspace-a", "admin"],
				)
				.then(() => {
					demoted = true;
				});
			pending.push(demotion);
			await waitForLock(async () => {
				const rows = await observer.unsafe(
					"SELECT wait_event_type = 'Lock' AS blocked FROM pg_stat_activity WHERE pid = $1",
					[demoterPid],
				);
				return rows[0]?.blocked === true;
			});
			expect(demoted).toBe(false);
			holderMayCommit.resolve(undefined);
			await expect(within(holder, 5_000, "fact-fence holder commit")).resolves.toBe(true);
			await within(demotion, 5_000, "demotion after the holder committed");
			expect(demoted).toBe(true);

			// After the demotion commits, the same fact fails closed under the shared lock.
			const stale = await createPostgresSharingAdapter({
				executor: executorFor(writer),
				resource,
				lockEligibleSubjects,
				revalidateAuthorizationFacts: roleFence,
			}).applyMutation({
				...makeRequest("project-a"),
				expectedSharingRevision: "1",
				mutation: { kind: "revokeMember", subject: { type: "user", id: "viewer" } },
				idempotencyKey: "revoke-after-demotion",
				idempotencyFingerprint: "fingerprint-revoke-after-demotion",
			});
			expect(stale).toEqual({ status: "invalid", reason: "identity_ineligible" });
		} catch (error) {
			hasBodyFailure = true;
			bodyFailure = error;
		} finally {
			release?.();
			releaseHolder?.();
			const cleanup = async (operation: () => Promise<unknown>) => {
				try {
					await operation();
				} catch (error) {
					if (!hasCleanupFailure) {
						hasCleanupFailure = true;
						cleanupFailure = error;
					}
				}
			};
			// lock_timeout bounds every pending statement server-side; this bounds the client too.
			await cleanup(() => within(Promise.allSettled(pending), 15_000, "pending transactions"));
			// Only drop what this test created, then prove nothing it named is left anywhere.
			if (schemaCreated)
				await cleanup(() =>
					observer.unsafe(`DROP SCHEMA IF EXISTS ${sqlIdentifier(schema)} CASCADE`),
				);
			await cleanup(async () => expect([...(await strayRelations(null))]).toEqual([]));
			await Promise.allSettled(connections.map(async (sql) => sql.close()));
		}
		if (hasBodyFailure) throw bodyFailure;
		if (hasCleanupFailure) throw cleanupFailure;
	},
	60_000,
);
