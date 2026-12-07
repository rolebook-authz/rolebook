import type { Database } from "bun:sqlite";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type SharingResourceConfigurations,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import {
	bunQueryWorkerHost,
	type QueryWorkerHandle,
	type QueryWorkerHost,
} from "../src/bun-query-host.js";
import type { SqliteQueryExecutor } from "../src/bun-query.js";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type ProtectedUpdateGuard,
	sharingTables,
	type SqliteSharingAdapter,
	type TransactionalTenantIdentityResolver,
} from "../src/index.js";
import { type WalFile, walFile } from "./bun-query-support.js";

/*
 * One protected-write deployment on the worker executor for the acceptance tests of
 * protected-worker.integration.test.ts: a WAL file, the worker executor on a chosen host, the
 * Sharing adapter, the policy store, the local identity projection and the protected-write adapter,
 * all on that one executor, plus an independent bun:sqlite connection for reading the outcome.
 */

export const actor = Object.freeze({ type: "user", id: "actor" });
export const owner = Object.freeze({ type: "user", id: "owner" });
export const scope = Object.freeze({ tenantId: "tenant", actor });

export const policy = definePolicy({
	version: "worker-protected-v1",
	resources: { document: { actions: ["read", "update", "delete"] } },
	roles: {
		editor: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
		owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
	},
} as never);

export const descriptor = {
	resourceType: "document",
	table: "document",
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "document", id: String(row.id) }, [], {
			title: row.title,
			visibility: row.visibility,
			score: row.score,
		}),
};
export const tables = sharingTables(descriptor);

export const managed = {
	target: {
		schema: "main",
		table: "document",
		userColumns: [
			"tenant_id",
			"id",
			"version",
			"title",
			"visibility",
			"score",
			"note",
			"rolebook_sharing_revision",
		],
	},
	fields: [
		{ field: "title", column: "title", codec: "text" },
		{ field: "visibility", column: "visibility", codec: "text" },
		{ field: "score", column: "score", codec: "safe-integer" },
		{ field: "note", column: "note", codec: "text", nullable: true },
	],
} as const;

const SCHEMA = [
	"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', score INTEGER NOT NULL DEFAULT 0, note TEXT, PRIMARY KEY (tenant_id, id))",
	"CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL, eligible INTEGER NOT NULL, revision INTEGER NOT NULL, assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))",
	"INSERT INTO identity_projection VALUES ('tenant', 'user', 'actor', 1, 1, '[]', '[]', '{}', NULL)",
	"INSERT INTO identity_projection VALUES ('tenant', 'user', 'owner', 1, 1, '[]', '[]', '{}', NULL)",
	// For callback writes outside the protected resource: escape probes and a deferred foreign key
	// whose violation makes COMMIT itself fail with the transaction still open.
	"CREATE TABLE side_effect (value TEXT)",
	"CREATE TABLE parent (id TEXT PRIMARY KEY)",
	"CREATE TABLE child (parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
] as const;

/** One message the executor posted to a worker. */
export interface Posted {
	/** 0 for the first worker the executor started, 1 for the second, and so on. */
	readonly worker: number;
	readonly op: string;
	readonly sql?: string;
}

/** Wrap `base`, recording every posted message and exit, and keeping each worker's handle. */
export function loggingHost(base: QueryWorkerHost = bunQueryWorkerHost): {
	readonly host: QueryWorkerHost;
	readonly posts: Posted[];
	readonly handles: QueryWorkerHandle[];
	/** The worker numbers whose exit was confirmed, in order. */
	readonly exits: number[];
} {
	const posts: Posted[] = [];
	const handles: QueryWorkerHandle[] = [];
	const exits: number[] = [];
	const host: QueryWorkerHost = (filename, events) => {
		const worker = handles.length;
		const handle = base(filename, {
			...events,
			exit: () => {
				exits.push(worker);
				events.exit();
			},
		});
		const logged: QueryWorkerHandle = {
			...handle,
			post(message) {
				const parsed = JSON.parse(message) as { op: string; sql?: string };
				posts.push({
					worker,
					op: parsed.op,
					...(parsed.sql === undefined ? {} : { sql: parsed.sql }),
				});
				handle.post(message);
			},
		};
		handles.push(logged);
		return logged;
	};
	return { host, posts, handles, exits };
}

export interface ProtectedIntent {
	readonly resource: { readonly type: "document"; readonly id: string };
	readonly action: string;
	readonly incarnationId: string;
	readonly idempotencyKey: string;
	readonly payload: unknown;
	readonly postVersion: string;
}

/** What an independent connection reads for one intent: the mutation, its receipt and its events. */
export interface Outcome {
	readonly title: unknown;
	readonly version: unknown;
	readonly receipts: number;
	readonly events: number;
}

export const ABSENT = Object.freeze({ title: "before", version: "1", receipts: 0, events: 0 });
export const PRESENT = Object.freeze({ title: "after", version: "2", receipts: 1, events: 1 });

export interface ProtectedWorld {
	readonly file: WalFile;
	readonly executor: SqliteQueryExecutor;
	readonly adapter: SqliteSharingAdapter;
	readonly store: ReturnType<typeof createSqlitePolicyStore>;
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly projection: ReturnType<typeof createSqliteLocalIdentityProjection>;
	/** An independent bun:sqlite connection to the same file. */
	readonly probe: Database;
	authority(options?: {
		readonly maxLifetimeMs?: number;
		readonly identity?: TransactionalTenantIdentityResolver;
	}): ReturnType<typeof createSqliteProtectedWriteAdapter>;
	/**
	 * A document at version 1, title "before", and a grant of each of `roles` on it to the actor,
	 * added to the actor's earlier grants.
	 */
	fixture(roles?: readonly string[]): Promise<ProtectedIntent>;
	/** The intent's outcome, read through `probe`. */
	outcome(intent: ProtectedIntent): Outcome;
	/** Rows of `side_effect`, read through `probe`. */
	sideEffects(): number;
	dispose(): Promise<void>;
}

/** The callback the acceptance tests run: title "after", version 2. */
export async function update(guard: ProtectedUpdateGuard): Promise<{ version: string }> {
	await guard.executor.query("UPDATE document SET title = 'after', version = '2' WHERE id = ?", [
		guard.resource.ref.id,
	]);
	return { version: "2" };
}

export async function protectedWorld(
	options: { readonly host?: QueryWorkerHost; readonly maxConnections?: number } = {},
): Promise<ProtectedWorld> {
	const file = walFile(SCHEMA);
	const executor = createBunSqliteQueryExecutorWithHost(
		{ filename: file.filename, maxConnections: options.maxConnections ?? 1 },
		options.host ?? bunQueryWorkerHost,
	);
	try {
		await applyResourceSharingMigrations(executor, descriptor);
		await applyPolicyStoreMigrations(executor);
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
	} catch (error) {
		await executor.close().catch(() => undefined);
		file.dispose();
		throw error;
	}
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const store = createSqlitePolicyStore({ executor });
	const sharing = await versionedSharing(adapter, store);
	const probe = file.connect();
	const authority: ProtectedWorld["authority"] = (choices = {}) =>
		createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: choices.identity ?? projection.identity,
			environmentId: "worker-test",
			authorityEpoch: "epoch",
			journalPrefix: "protected",
			managed,
			...(choices.maxLifetimeMs === undefined ? {} : { maxLifetimeMs: choices.maxLifetimeMs }),
		});
	return {
		file,
		executor,
		adapter,
		store,
		sharing,
		projection,
		probe,
		authority,
		async fixture(roles = ["editor"]) {
			const id = crypto.randomUUID();
			await executor.query(
				"INSERT INTO document (tenant_id, id, version, title) VALUES ('tenant', ?, '1', 'before')",
				[id],
			);
			await adapter.initializeResource({
				tenantId: "tenant",
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: new Date(),
			});
			const incarnation = await executor.query(
				`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id = ?`,
				[id],
			);
			// The actor keeps the grants of earlier fixtures.
			for (const role of roles)
				await executor.query(
					"UPDATE identity_projection SET revision = revision + 1, assignments = json_insert(assignments, '$[#]', json(?)) WHERE id = 'actor'",
					[
						JSON.stringify({
							subject: actor,
							role,
							scope: { resource: { type: "document", id }, appliesTo: "self" },
						}),
					],
				);
			return {
				resource: { type: "document", id },
				action: "update",
				incarnationId: String(incarnation.rows[0]?.incarnation_id),
				idempotencyKey: crypto.randomUUID(),
				payload: { title: "after" },
				postVersion: "2",
			};
		},
		outcome(intent) {
			const row = probe
				.query("SELECT title, version FROM document WHERE tenant_id = 'tenant' AND id = ?")
				.get(intent.resource.id) as { title: unknown; version: unknown } | null;
			const receipts = probe
				.query("SELECT count(*) AS n FROM protected_receipt_v1 WHERE idempotency_key = ?")
				.get(intent.idempotencyKey) as { n: number };
			const events = probe
				.query(
					"SELECT count(*) AS n FROM protected_outbox_v1 WHERE json_extract(payload, '$.resource.id') = ?",
				)
				.get(intent.resource.id) as { n: number };
			return {
				title: row?.title,
				version: row?.version,
				receipts: receipts.n,
				events: events.n,
			};
		},
		sideEffects() {
			return (probe.query("SELECT count(*) AS n FROM side_effect").get() as { n: number }).n;
		},
		async dispose() {
			await executor.close().catch(() => undefined);
			file.dispose();
		},
	};
}

async function versionedSharing(
	adapter: SqliteSharingAdapter,
	store: ReturnType<typeof createSqlitePolicyStore>,
): Promise<VersionedResourceSharing<SharingResourceConfigurations>> {
	return (await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				document: {
					adapter,
					ownershipRole: "owner",
					memberRoles: { editor: "editor" },
					actions: { read: "document:read", update: "document:update", delete: "document:delete" },
					management: {
						members: "document:update",
						invitations: "document:update",
						ownership: "document:update",
					},
				},
			},
		}),
		policyStore: store,
		identity: {
			async resolvePrincipal(): Promise<never> {
				throw new Error("External identity forbidden");
			},
			async matchesInvitationRecipient(): Promise<never> {
				throw new Error("External identity forbidden");
			},
		},
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
	})) as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
}

/** The same deployment's pieces built on `executor` instead, for admission checks. */
export async function admissionOn(
	executor: ParameterizedSqliteExecutor,
	storeExecutor: ParameterizedSqliteExecutor = executor,
): Promise<() => ReturnType<typeof createSqliteProtectedWriteAdapter>> {
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const store = createSqlitePolicyStore({ executor: storeExecutor });
	const sharing = await versionedSharing(adapter, store);
	return () =>
		createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "worker-test",
			authorityEpoch: "epoch",
			journalPrefix: "protected",
			managed,
		});
}

/*
 * A managed-move deployment on the worker executor: documents under folders, with the parent
 * mapping of tests/managed-move.integration.test.ts reduced to what one move needs.
 */

const MOVE_SCHEMA = [
	"CREATE TABLE folder (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL, label TEXT, enabled INTEGER NOT NULL, quota INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (tenant_id, id))",
	"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, parent_id TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY (tenant_id, id), FOREIGN KEY (tenant_id, parent_id) REFERENCES folder (tenant_id, id))",
	"CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL, eligible INTEGER NOT NULL, revision INTEGER NOT NULL, assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))",
	"INSERT INTO identity_projection VALUES ('tenant', 'user', 'actor', 1, 1, '[]', '[]', '{}', NULL)",
	"INSERT INTO identity_projection VALUES ('tenant', 'user', 'owner', 1, 1, '[]', '[]', '{}', NULL)",
] as const;

const moveDescriptor = {
	resourceType: "document",
	table: "document",
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "document", id: String(row.id) },
			[{ type: "folder", id: String(row.parent_id) }],
			{ title: row.title, parentId: row.parent_id },
		),
};
const moveTables = sharingTables(moveDescriptor);

const movePolicy = definePolicy({
	version: "worker-move-v1",
	resources: {
		folder: { actions: ["remove", "accept"] },
		document: { parent: "folder", actions: ["move"] },
	},
	roles: {
		owner: { scope: "document", rules: [{ effect: "allow", permission: "document:move" }] },
		member: { scope: "document", rules: [{ effect: "allow", permission: "document:move" }] },
		parent_admin: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:remove" },
				{ effect: "allow", permission: "folder:accept" },
			],
		},
	},
} as never);

export interface MoveIntent {
	readonly resource: { readonly type: "document"; readonly id: string };
	readonly action: string;
	readonly incarnationId: string;
	readonly idempotencyKey: string;
	readonly expectedVersion: string;
	readonly postVersion: string;
	readonly sourceParent: {
		readonly id: string;
		readonly incarnationId: string;
		readonly version: string;
	};
	readonly destinationParent: {
		readonly id: string;
		readonly incarnationId: string;
		readonly version: string;
	};
}

export interface MoveWorld {
	readonly file: WalFile;
	readonly executor: SqliteQueryExecutor;
	readonly probe: Database;
	readonly authority: ReturnType<typeof createSqliteProtectedWriteAdapter>;
	/** A document under a source folder, a destination folder, and the grants a move needs. */
	fixture(): Promise<MoveIntent>;
	/** The document's parent and version, its receipt and its outbox events, read through `probe`. */
	outcome(intent: MoveIntent): {
		readonly parent: unknown;
		readonly version: unknown;
		readonly receipts: number;
		readonly events: number;
	};
	dispose(): Promise<void>;
}

export async function moveWorld(): Promise<MoveWorld> {
	const file = walFile(MOVE_SCHEMA);
	const executor = createBunSqliteQueryExecutorWithHost(
		{ filename: file.filename, maxConnections: 1 },
		bunQueryWorkerHost,
	);
	await applyResourceSharingMigrations(executor, moveDescriptor);
	await applyPolicyStoreMigrations(executor);
	await applyProtectedWriteMigrations(executor, { tablePrefix: "move" });
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: moveDescriptor,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const store = createSqlitePolicyStore({ executor });
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy: movePolicy,
			resources: {
				document: {
					adapter,
					ownershipRole: "owner",
					memberRoles: { member: "member" },
					actions: { move: "document:move" },
					management: {
						members: "document:move",
						invitations: "document:move",
						ownership: "document:move",
					},
				},
			},
		}),
		policyStore: store,
		identity: {
			async resolvePrincipal(): Promise<never> {
				throw new Error("External identity forbidden");
			},
			async matchesInvitationRecipient(): Promise<never> {
				throw new Error("External identity forbidden");
			},
		},
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
	});
	const authority = createSqliteProtectedWriteAdapter({
		adapter,
		sharing,
		identity: projection.identity,
		environmentId: "worker-move",
		authorityEpoch: "epoch",
		journalPrefix: "move",
		managed: {
			target: {
				schema: "main",
				table: "document",
				userColumns: [
					"tenant_id",
					"id",
					"version",
					"parent_id",
					"title",
					"rolebook_sharing_revision",
				],
			},
			fields: [{ field: "title", column: "title", codec: "text" }],
		},
		managedMove: {
			parentIdColumn: "parent_id",
			parent: {
				resourceType: "folder",
				schema: "main",
				table: "folder",
				tenantColumn: "tenant_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
				expiresAtColumn: "expires_at",
				userColumns: [
					"tenant_id",
					"id",
					"version",
					"incarnation",
					"label",
					"enabled",
					"quota",
					"expires_at",
				],
				fields: [
					{ field: "label", column: "label", codec: "text", nullable: true },
					{ field: "enabled", column: "enabled", codec: "boolean" },
					{ field: "quota", column: "quota", codec: "safe-integer" },
				],
			},
			sourceAction: "remove",
			destinationAction: "accept",
		},
	});
	const probe = file.connect();
	return {
		file,
		executor,
		probe,
		authority,
		async fixture() {
			const id = crypto.randomUUID();
			const source = crypto.randomUUID();
			const destination = crypto.randomUUID();
			const sourceIncarnation = crypto.randomUUID();
			const destinationIncarnation = crypto.randomUUID();
			for (const [parent, incarnation] of [
				[source, sourceIncarnation],
				[destination, destinationIncarnation],
			] as const)
				await executor.query(
					"INSERT INTO folder (tenant_id, id, version, incarnation, label, enabled, quota, expires_at) VALUES ('tenant', ?, '1', ?, 'folder', 1, 1, NULL)",
					[parent, incarnation],
				);
			await executor.query(
				"INSERT INTO document (tenant_id, id, version, parent_id, title) VALUES ('tenant', ?, '1', ?, 'before')",
				[id, source],
			);
			await adapter.initializeResource({
				tenantId: "tenant",
				resourceId: id,
				actor: owner,
				owner,
				occurredAt: new Date(),
			});
			await executor.query(
				`INSERT INTO ${moveTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', ?, 'user', 'actor', 'member', 0, 'user', 'owner')`,
				[id],
			);
			await executor.query(
				"UPDATE identity_projection SET revision = revision + 1, assignments = ? WHERE id = 'actor'",
				[
					JSON.stringify(
						[source, destination].map((folder) => ({
							subject: actor,
							role: "parent_admin",
							scope: { resource: { type: "folder", id: folder }, appliesTo: "self" },
						})),
					),
				],
			);
			const incarnation = await executor.query(
				`SELECT incarnation_id FROM ${moveTables.owner} WHERE resource_id = ?`,
				[id],
			);
			return {
				resource: { type: "document", id },
				action: "move",
				incarnationId: String(incarnation.rows[0]?.incarnation_id),
				idempotencyKey: crypto.randomUUID(),
				expectedVersion: "1",
				postVersion: "2",
				sourceParent: { id: source, incarnationId: sourceIncarnation, version: "1" },
				destinationParent: {
					id: destination,
					incarnationId: destinationIncarnation,
					version: "1",
				},
			};
		},
		outcome(intent) {
			const row = probe
				.query("SELECT parent_id, version FROM document WHERE tenant_id = 'tenant' AND id = ?")
				.get(intent.resource.id) as { parent_id: unknown; version: unknown } | null;
			const receipts = probe
				.query("SELECT count(*) AS n FROM move_receipt_v1 WHERE idempotency_key = ?")
				.get(intent.idempotencyKey) as { n: number };
			const events = probe
				.query(
					"SELECT count(*) AS n FROM move_outbox_v1 WHERE json_extract(payload, '$.resource.id') = ?",
				)
				.get(intent.resource.id) as { n: number };
			return {
				parent: row?.parent_id,
				version: row?.version,
				receipts: receipts.n,
				events: events.n,
			};
		},
		async dispose() {
			await executor.close().catch(() => undefined);
			file.dispose();
		},
	};
}
