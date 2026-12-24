/**
 * One small application, built on whichever copy of the packages it is given.
 *
 * `agent-runs-published.integration.test.ts` calls it with the packages under test and, in a child
 * process, with the published ones, over one schema. Everything imported here is a type, so this
 * file never decides which version runs.
 */
import type * as Core from "@rolebook/core";
import type * as Sharing from "@rolebook/sharing";
import type { Pool } from "pg";
import type * as Postgres from "../src/index.js";
import type { SerializablePostgresTransaction } from "../src/sql.js";

export interface FixtureModules {
	readonly core: typeof Core;
	readonly sharing: typeof Sharing;
	readonly postgres: typeof Postgres;
}

export const TENANT = "tenant";
export const AUDIENCE = "documents-api";
export const EPOCH = "epoch-1";
export const ENVIRONMENT = "test";
export const alice = { type: "user", id: "alice" } as const;
export const agent = { type: "agent", id: "writer" } as const;

export function createFixture(
	{ core, sharing: api, postgres: pg }: FixtureModules,
	{ pool, schema, key }: { readonly pool: Pool; readonly schema: string; readonly key: string },
) {
	let statements = 0;
	const executor = pg.createPgExecutor({
		async connect() {
			const client = await pool.connect();
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				query(sql, values) {
					statements += 1;
					return client.query(sql, values);
				},
				release(error) {
					client.release(error);
				},
			};
		},
	});
	const projection = pg.createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const descriptor = {
		delegation: { tablePrefix: "dg", schema },
		resourceType: "document",
		table: [schema, "document"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			core.trustedResource({ type: "document", id: String(row.id) }, [], { title: row.title }),
	};
	const adapter = pg.createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: pg.createPostgresPolicyFence({ schema }),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const tables = pg.sharingTables(descriptor);
	const policy = core.definePolicy({
		version: "published-v1",
		resources: { document: { actions: ["read", "edit"] } },
		roles: {
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
			editor: { scope: "document", rules: [{ effect: "allow", permission: "document:edit" }] },
		},
	});
	const service = api.createDelegationGrantService({
		model: api.createDelegationGrantModel({
			delegableOperations: [
				{ profile: "check", permission: "document:read" },
				{ profile: "managed.update", permission: "document:edit" },
			],
		}),
		registry: api.createDelegationFactRegistry({ version: "v1", entries: [] }),
		receivingAudience: AUDIENCE,
	});
	const source: Sharing.RestoreEpochAuthority = {
		async admitLease({ authority }) {
			return {
				authority,
				epochSequence: "1",
				generation: "1",
				restoreEpoch: EPOCH,
				observedAtMs: 0,
				expiresAtMs: 253402300799999,
			};
		},
	};
	const resolveAnchor = async (
		tx: SerializablePostgresTransaction,
		tenantId: string,
		ref: Core.ResourceRef,
	) => {
		const { rows } = await tx.query(
			`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id=$1 AND resource_id=$2`,
			[tenantId, ref.id],
		);
		const incarnationId = rows[0]?.incarnation_id;
		return incarnationId === undefined ? undefined : { incarnationId: String(incarnationId) };
	};
	return {
		adapter,
		service,
		/** Runs `work` and answers how many statements it sent. */
		async counted(work: () => Promise<unknown>) {
			const before = statements;
			const result = await work();
			return { result, statements: statements - before };
		},
		async migrate() {
			for (const sql of [
				"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,title TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
				"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
				"INSERT INTO identity_projection VALUES ('tenant','user','alice',true,1,'[]','[]','{}',NULL),('tenant','agent','writer',true,1,'[]','[]','{}',NULL)",
				...pg.createResourceSharingMigrations(descriptor).map((migration) => migration.sql),
				...pg.createPolicyStoreMigrations().map((migration) => migration.sql),
			])
				await executor.query(sql);
			await pg.applyPostgresMigrations(
				executor,
				pg.createProtectedWriteMigrations({ tablePrefix: "doc" }),
			);
		},
		async protectedWrites() {
			const sharing = await api.createVersionedSharing({
				definition: api.defineSharing({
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
				policyStore: pg.createPostgresPolicyStore({ executor, schema }),
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: api.createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
			});
			return pg.createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: ENVIRONMENT,
				authorityEpoch: EPOCH,
				journalPrefix: "doc",
				managed: {
					target: {
						schema,
						table: "document",
						userColumns: ["tenant_id", "id", "version", "title", "rolebook_sharing_revision"],
					},
					fields: [{ field: "title", column: "title", codec: "text" }],
				},
				delegatedAttempts: {
					source,
					key,
					application: "tests",
					authoritySet: "sharing",
					now: Date.now,
				},
				delegatedWriteAuthority: { service, resolveAnchor },
			});
		},
		/** A document that `alice` owns. */
		async document() {
			const id = crypto.randomUUID();
			await pool.query(
				"INSERT INTO document(tenant_id,id,version,title) VALUES ($1,$2,'1','before')",
				[TENANT, id],
			);
			await adapter.initializeResource({
				tenantId: TENANT,
				resourceId: id,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			});
			const { rows } = await pool.query(
				`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=$1`,
				[id],
			);
			return { id, incarnationId: String(rows[0].incarnation_id) };
		},
	};
}

export type FixtureDocument = Awaited<ReturnType<ReturnType<typeof createFixture>["document"]>>;

export const updateOf = ({ id, incarnationId }: FixtureDocument, from: number) => ({
	resource: { type: "document", id },
	action: "edit",
	incarnationId,
	expectedVersion: String(from),
	postVersion: String(from + 1),
	patch: { title: `edit ${from}` },
});

export const boundsOf = ({ id, incarnationId }: FixtureDocument, expiresAt: number) => ({
	operations: [
		{
			profile: "managed.update" as const,
			permission: "document:edit",
			fields: { resourceWide: false, exact: ["title"] },
		},
	],
	anchor: { resource: { type: "document", id }, incarnationId, appliesTo: "self" as const },
	expiresAt,
});
