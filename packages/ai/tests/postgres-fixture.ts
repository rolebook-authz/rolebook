/**
 * A complete PostgreSQL setup for agent edits: sharing, delegated runs, protected writes, the
 * approval queue and the invocation store. It uses `ROLEBOOK_POSTGRES_TEST_URL` when that is set,
 * and an in-process PGlite database otherwise. Both run the same SQL through the same adapters.
 */
import { PGlite } from "@electric-sql/pglite";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type TenantContext,
} from "@rolebook/sharing";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	sharingTables,
	type MutationReceipt,
	type SerializablePostgresTransaction,
} from "@rolebook/sharing-postgres";
import {
	createPostgresApprovalStore,
	createPostgresApprovalStoreMigrations,
} from "@rolebook/sharing-postgres/guardrails";
import { createAgentRuns, type AgentRunRef, type VerifiedRun } from "@rolebook/sharing/agent-runs";
import { Pool } from "pg";
import type { ToolInvocation, ToolInvocationStore } from "../src/index.js";

export const postgresUrl = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;
if (!postgresUrl && /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES ?? ""))
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");

interface Result {
	rows: any[];
	rowCount: number | null;
	command?: string;
}
interface Client {
	query(sql: string, values?: unknown[]): Promise<Result>;
	release(error?: Error | boolean): void;
}
interface Database {
	connect(): Promise<Client>;
	end(): Promise<void>;
}

/** PGlite has one session, so a checked-out client holds it until release, like a pool of one. */
async function pgliteDatabase(schema: string): Promise<Database> {
	// node-postgres returns int8 as text.
	const db = await PGlite.create({ parsers: { 20: (value) => value } });
	await db.exec(`CREATE SCHEMA ${schema}; SET search_path = ${schema}`);
	let last: Promise<unknown> = Promise.resolve();
	return {
		async connect() {
			const { promise, resolve } = Promise.withResolvers<undefined>();
			const previous = last;
			last = promise;
			await previous;
			return {
				async query(sql, values = []) {
					// Like node-postgres: without parameters, several statements may run in one query.
					const { rows, affectedRows } =
						values.length > 0
							? await db.query(sql, values)
							: ((await db.exec(sql)).at(-1) ?? { rows: [], affectedRows: 0 });
					return { rows, rowCount: affectedRows || rows.length, command: sql.split(" ")[0] ?? "" };
				},
				release: () => resolve(undefined),
			};
		},
		end: () => db.close(),
	};
}

async function serverDatabase(schema: string, connectionString: string): Promise<Database> {
	const pool = new Pool({
		connectionString,
		max: 4,
		options: `-c search_path=${schema} -c statement_timeout=10000`,
	});
	await pool.query(`CREATE SCHEMA ${schema}`);
	return {
		connect: () => pool.connect() as Promise<Client>,
		async end() {
			await pool.query(`DROP SCHEMA ${schema} CASCADE`);
			await pool.end();
		},
	};
}

export const alice = { type: "user", id: "alice" } as const;
export const manager = { type: "user", id: "manager" } as const;
export const agent = { type: "agent", id: "writer" } as const;
export const owner: TenantContext = { tenantId: "tenant", actor: alice };
export const AUDIENCE = "documents-ai";

export const policy = definePolicy({
	version: "ai-tools-v1",
	resources: { document: { actions: ["read", "edit"] } },
	roles: {
		editor: { scope: "document", rules: [{ effect: "allow", permission: "document:edit" }] },
		owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:*" },
				{ effect: "deny", permission: "document:read", fields: ["secret"] },
			],
		},
	},
});

export async function createFixture() {
	const schema = `ai_${crypto.randomUUID().replaceAll("-", "")}`;
	const database = postgresUrl
		? await serverDatabase(schema, postgresUrl)
		: await pgliteDatabase(schema);
	/** Runs once, after the server acknowledged the next matching statement. */
	let afterStatement: { match: RegExp; run: () => void } | undefined;
	const executor = createPgExecutor({
		async connect() {
			const client = await database.connect();
			return {
				async query(sql: string, values?: unknown[]) {
					const result = await client.query(sql, values);
					if (afterStatement?.match.test(sql)) {
						const { run } = afterStatement;
						afterStatement = undefined;
						run();
					}
					return result;
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	} as never);
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const descriptor = {
		delegation: { tablePrefix: "dg", schema },
		resourceType: "document",
		table: [schema, "document"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, []),
	};
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createPostgresPolicyFence({ schema }),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const tables = sharingTables(descriptor);
	for (const sql of [
		"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,title TEXT NOT NULL,secret TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
		"INSERT INTO identity_projection VALUES ('tenant','user','alice',true,1,'[]','[]','{}',NULL),('tenant','user','bob',true,1,'[]','[]','{}',NULL),('tenant','agent','writer',true,1,'[]','[]','{}',NULL)",
		`CREATE TABLE ai_tool_invocation (
			tenant_id text NOT NULL,
			run_id text NOT NULL,
			tool_call_id text NOT NULL,
			invocation_id text NOT NULL,
			digest text NOT NULL,
			change jsonb NOT NULL,
			attempted boolean NOT NULL DEFAULT false,
			attempt_handle text,
			PRIMARY KEY (tenant_id, run_id, tool_call_id)
		)`,
		...createResourceSharingMigrations(descriptor).map((migration) => migration.sql),
		...createPolicyStoreMigrations().map((migration) => migration.sql),
		...createPostgresApprovalStoreMigrations({ schema }).map((migration) => migration.sql),
	])
		await executor.query(sql);
	await applyPostgresMigrations(executor, createProtectedWriteMigrations({ tablePrefix: "doc" }));
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				document: {
					adapter,
					ownershipRole: "owner",
					memberRoles: { editor: "editor" },
					actions: { read: "document:read", edit: "document:edit" },
					management: {
						members: "document:edit",
						invitations: "document:edit",
						ownership: "document:edit",
					},
				},
			},
		}),
		policyStore: createPostgresPolicyStore({ executor, schema }),
		identity: {
			async resolvePrincipal() {
				throw new Error("Not used");
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(generateListingCursorKey()),
	});
	const service = createDelegationGrantService({
		model: createDelegationGrantModel({
			delegableOperations: [{ profile: "managed.update", permission: "document:edit" }],
		}),
		registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
		receivingAudience: AUDIENCE,
	});
	const protectedWrites = createPostgresProtectedWriteAdapter({
		adapter,
		sharing,
		identity: projection.identity,
		environmentId: "test",
		authorityEpoch: "epoch-1",
		journalPrefix: "doc",
		managed: {
			target: {
				schema,
				table: "document",
				userColumns: ["tenant_id", "id", "version", "title", "secret", "rolebook_sharing_revision"],
			},
			fields: [{ field: "title", column: "title", codec: "text" }],
		},
		delegatedAttempts: {
			source: {
				async admitLease({ authority }) {
					return {
						authority,
						epochSequence: "1",
						generation: "1",
						restoreEpoch: "epoch-1",
						observedAtMs: 0,
						expiresAtMs: 253402300799999,
					};
				},
			},
			key: generateListingCursorKey(),
			application: "tests",
			authoritySet: "sharing",
			now: Date.now,
		},
		delegatedWriteAuthority: {
			service,
			async resolveAnchor(tx, tenantId, ref) {
				const { rows } = await tx.query(
					`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id=$1 AND resource_id=$2`,
					[tenantId, ref.id],
				);
				return rows[0] ? { incarnationId: String(rows[0].incarnation_id) } : undefined;
			},
		},
	});
	const errors: unknown[] = [];
	const runs = createAgentRuns<SerializablePostgresTransaction, VerifiedRun, MutationReceipt>({
		authority: protectedWrites.agentRunAuthority(),
		verifyRun: (run) => run,
		maxRunTtlMs: 600_000,
		onInternalError: (error) => errors.push(error),
	});

	const invocations: ToolInvocationStore = {
		async load({ tenantId, runId, toolCallId }) {
			const { rows } = await executor.query(
				`SELECT invocation_id, digest, change, attempted, attempt_handle FROM ai_tool_invocation
				 WHERE tenant_id = $1 AND run_id = $2 AND tool_call_id = $3`,
				[tenantId, runId, toolCallId],
			);
			const [row] = rows;
			if (!row) return undefined;
			return {
				invocationId: row.invocation_id,
				digest: row.digest,
				update: row.change,
				attempted: row.attempted,
				...(row.attempt_handle === null ? {} : { attemptHandle: row.attempt_handle }),
			} as unknown as ToolInvocation;
		},
		async reserve(key, { invocationId, digest, update }) {
			await executor.query(
				`INSERT INTO ai_tool_invocation
				 (tenant_id, run_id, tool_call_id, invocation_id, digest, change)
				 VALUES ($1, $2, $3, $4, $5, $6::text::jsonb) ON CONFLICT DO NOTHING`,
				[key.tenantId, key.runId, key.toolCallId, invocationId, digest, JSON.stringify(update)],
			);
			const stored = await invocations.load(key);
			if (!stored) throw new Error("The invocation was not saved");
			return stored;
		},
		async markAttempted({ tenantId, runId, toolCallId }, attemptHandle) {
			const { rowCount } = await executor.query(
				`UPDATE ai_tool_invocation
				 SET attempted = true, attempt_handle = COALESCE($4, attempt_handle)
				 WHERE tenant_id = $1 AND run_id = $2 AND tool_call_id = $3`,
				[tenantId, runId, toolCallId, attemptHandle ?? null],
			);
			if (rowCount !== 1) throw new Error("Unknown tool invocation");
		},
	};

	const row = async (id: string) =>
		(await executor.query("SELECT version, title, secret FROM document WHERE id=$1", [id])).rows[0];
	return {
		executor,
		schema,
		authority: protectedWrites.agentRunAuthority(),
		errors,
		runs,
		invocations,
		approvalStore: createPostgresApprovalStore({ executor, schema }),
		row,
		/** Everything a committed edit writes. */
		async receipts() {
			const { rows } = await executor.query("SELECT COUNT(*)::int AS count FROM doc_receipt_v1");
			return Number(rows[0]?.count);
		},
		/** One document of Alice, and a run that may change its title. */
		async document() {
			const id = crypto.randomUUID();
			await executor.query(
				"INSERT INTO document(tenant_id,id,version,title,secret) VALUES ('tenant',$1,'1','Draft','salary: 100')",
				[id],
			);
			await adapter.initializeResource({
				tenantId: "tenant",
				resourceId: id,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			});
			const { rows } = await executor.query(
				`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=$1`,
				[id],
			);
			const incarnationId = String(rows[0]?.incarnation_id);
			const resource = { type: "document", id };
			const started = await runs.start(owner, {
				agent,
				anchor: { resource, incarnationId, appliesTo: "self" },
				operations: [
					{
						profile: "managed.update",
						permission: "document:edit",
						fields: { resourceWide: false, exact: ["title"] },
					},
				],
				expiresAt: Date.now() + 300_000,
				idempotencyKey: `job-${id}`,
			});
			if (!started.ok) throw new Error(`${started.code}: ${errors.join()}`);
			return { id, resource, incarnationId, run: started.run };
		},
		async bind(run: AgentRunRef) {
			const bound = await runs.bind({ ...run, agent });
			if (!bound.ok) throw new Error(bound.code);
			return bound.run;
		},
		/** Takes the document away from Alice in the database only. */
		loseOwnership: (id: string) =>
			executor.query(`UPDATE ${tables.owner} SET subject_id='bob' WHERE resource_id=$1`, [id]),
		/** The database commits, but the connection breaks before the answer arrives. */
		loseNextCommitAnswer() {
			afterStatement = {
				match: /^COMMIT$/,
				run: () => {
					throw new Error("connection lost after COMMIT");
				},
			};
		},
		close: () => database.end(),
	};
}
export type Fixture = Awaited<ReturnType<typeof createFixture>>;
