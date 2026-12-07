/**
 * Test-only fixture of the C1 PostgreSQL control suite (extracted verbatim from
 * `hierarchy-control.integration.test.ts` so the J-only diagnostic reuses the SAME fixture).
 * The admin connection is the failed step-1 configuration (`max: 2`,
 * no injected session lock_timeout). No production logic is copied here.
 */
import { expect, test } from "bun:test";
import { canonicalPolicyJson, definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
	type PolicyStore,
	policyDigest,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createPostgresHierarchyControl,
	postgresHierarchyControlOperations,
	postgresHierarchyControlReadConfirmerOf,
} from "../src/hierarchy-control.js";
import {
	configurePostgresAdapterHierarchyReads,
	registerInheritedCorruptionConfirmation,
} from "../src/hierarchy-reads.js";
import { HIERARCHY_CONTROL_PREFIX, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { postgresTestUrl } from "./postgres-gate.js";

export const postgresTest = postgresTestUrl ? test : test.skip;
export const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
export const EPOCH = "epoch-1";
export const TENANT_UUID = "5555abcd-5555-4555-8555-55555555abcd";
export const user = (id: string) => ({ type: "user", id });
export const ref = (type: string, id: string) => ({ type, id });
export const structural = ["read", "manage", "create", "add", "remove", "delete", "move"];
export const TYPES = ["workspace", "folder", "document"] as const;

export const resources = {
	tenant_admin: {
		actions: ["root_create", "root_place", "adopt", "enroll", "activate", "release", "repair"],
	},
	workspace: { actions: structural },
	folder: { parent: "workspace", actions: structural },
	document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
} as const;
export const roles = {
	tenant_operator: {
		scope: "tenant_admin",
		rules: [{ effect: "allow", permission: "tenant_admin:*" }],
	},
	tenant_no_enroll: {
		scope: "tenant_admin",
		rules: [{ effect: "deny", permission: "tenant_admin:enroll" }],
	},
	space_admin: {
		scope: "workspace",
		rules: [
			{ effect: "allow", permission: "workspace:*" },
			{ effect: "allow", permission: "folder:*" },
			{ effect: "allow", permission: "document:*" },
		],
	},
	workspace_owner: {
		scope: "workspace",
		rules: [{ effect: "allow", permission: "workspace:manage" }],
	},
	workspace_viewer: {
		scope: "workspace",
		rules: [{ effect: "allow", permission: "workspace:read" }],
	},
	folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:manage" }] },
	folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	document_owner: {
		scope: "document",
		rules: [{ effect: "allow", permission: "document:manage" }],
	},
	document_viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
} as const;
export const policy = definePolicy({ version: "1", resources, roles } as never);
export const policy2 = definePolicy({
	version: "2",
	resources,
	roles: {
		...roles,
		folder_auditor: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
} as never);
export const commandMap = {
	bootstrap: {
		type: "tenant_admin",
		actions: {
			adoption: "tenant_admin:adopt",
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: {
		workspace: {
			delete: "workspace:delete",
			move: "workspace:move",
			createChild: "workspace:create",
			addChild: "workspace:add",
			removeChild: "workspace:remove",
		},
		folder: {
			delete: "folder:delete",
			move: "folder:move",
			createChild: "folder:create",
			addChild: "folder:add",
			removeChild: "folder:remove",
		},
		document: { delete: "document:delete", move: "document:move" },
	},
} as const;
export const sharingConfig = (type: string, adapter: unknown) => ({
	adapter,
	memberRoles: { viewer: `${type}_viewer` },
	ownershipRole: `${type}_owner`,
	actions: { read: `${type}:read` },
	management: {
		members: `${type}:manage`,
		invitations: `${type}:manage`,
		ownership: `${type}:manage`,
	},
});

export async function publish(store: PolicyStore, version: ReturnType<typeof definePolicy>) {
	const digest = policyDigest(version);
	const at = new Date();
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(version),
			createdAt: at,
			createdBy: user("op"),
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor: user("op"),
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: user("op"),
		audit: {
			id: crypto.randomUUID(),
			action: "policy.activated",
			digest,
			actor: user("op"),
			occurredAt: at,
		},
	});
}

export const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("remote directory unavailable");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

/** Every statement the fixture pool's pg clients send (see the command suite's `tracePool`). */
export function tracePool(pool: Pool) {
	const statements: { text: string; values: unknown[]; client: number }[] = [];
	let onStatement: ((text: string, values: unknown[]) => Promise<void> | void) | undefined;
	const connect = pool.connect.bind(pool) as () => Promise<{
		query: (...args: unknown[]) => unknown;
	}>;
	const traced = new WeakSet<object>();
	let clients = 0;
	(pool as unknown as { connect: () => Promise<unknown> }).connect = async () => {
		const client = await connect();
		if (!traced.has(client)) {
			traced.add(client);
			const id = ++clients;
			const query = client.query.bind(client);
			client.query = (async (text: unknown, values?: unknown) => {
				if (typeof text === "string") {
					statements.push({ text, values: Array.isArray(values) ? values : [], client: id });
					await onStatement?.(text, Array.isArray(values) ? values : []);
				}
				return query(text, values);
			}) as typeof client.query;
		}
		return client;
	};
	return {
		statements,
		set hook(value: typeof onStatement) {
			onStatement = value;
		},
	};
}

/**
 * Lock-acquiring statements of one control attempt, ranked: T0 registry SHARE=0, B=1, A=2, H=3,
 * Gg S=3.25, codec header CAS=3.5, R (bootstrap)=4, G/T=5, E/I=6, P=7, effects=8, J=9. Locking
 * reads are ranked by relation (the A-referential inventory progress row with the effects); writes
 * after the B/A/H/Gg prefix are effects (receipt insert = J). A graph-table write stays an effect.
 * Rank 3.25 is only `FOR SHARE` of the quoted `*_group_graph` relation. `FOR UPDATE`, an unquoted
 * name, a `*_group_graph_*` suffix, and node or edge locks stay unclassified. A direct membership
 * or registry-endpoint row lock is rank E when a control trace takes one; it is not classified
 * G/T from a method name. Policy-catalog relations stay rank 5. An unexpected lock still throws.
 */
export function controlRanks(statements: readonly { text: string; values: unknown[] }[]) {
	const ranks: { rank: number; key: string; text: string }[] = [];
	let prefixDone = false;
	for (const { text, values } of statements) {
		const sql = text.toLowerCase().trim();
		const locking = /\bfor (share|update)\b/.test(sql);
		const write = /^(insert|update|delete)\b/.test(sql);
		const t0 = sql.startsWith("lock table");
		if (!locking && !write && !t0) continue;
		const key = JSON.stringify([text, values]);
		let rank: number;
		if (t0) rank = 0;
		else if (sql.includes("_principal_generation")) rank = 7;
		else if (write && sql.includes("_control_receipt")) rank = 9;
		else if (write && sql.includes("_tenant_key_codec")) rank = 3.5;
		else if (write && sql.includes("_tenant_writer_barrier") && !prefixDone) rank = 1;
		else if (write) rank = 8;
		// Server-owned inventory progress, read FOR UPDATE under A X just before it is rewritten.
		else if (sql.includes("_hierarchy_inventory")) rank = 8;
		else if (sql.includes("_tenant_writer_barrier")) rank = 1;
		else if (sql.includes("_hierarchy_admission")) rank = 2;
		else if (sql.includes("_hierarchy_tenant")) rank = 3;
		else if (
			!write &&
			/\bfor share\b/.test(sql) &&
			!/\bfor update\b/.test(sql) &&
			/"[a-z0-9_]*_group_graph"/.test(sql)
		)
			rank = 3.25;
		else if (sql.includes("tenant_admin") || sql.endsWith("for share of r")) rank = 4;
		else if (sql.includes("_hierarchy_link") && sql.endsWith("for update")) rank = 7.5;
		else if (/rolebook_policy_|rolebook_tenant_role|_descriptor_profile|_policy_issuer/.test(sql))
			rank = 5;
		else if (sql.includes("identity_projection")) rank = 6;
		else throw new Error(`unclassified lock statement: ${text}`);
		if (rank > 1) prefixDone = true;
		ranks.push({ rank, key, text });
	}
	return ranks;
}

/** No earlier rank after a later one, except re-asserting an identical held lock (commit fences). */
export function expectCanonicalOrder(
	ranks: readonly { rank: number; key: string; text: string }[],
) {
	let highest = -1;
	const held = new Set<string>();
	for (const { rank, key, text } of ranks) {
		if (rank < highest && !held.has(key)) throw new Error(`rank ${rank} after ${highest}: ${text}`);
		held.add(key);
		highest = Math.max(highest, rank);
	}
}

/**
 * TEST-ONLY exact error-reference proof: registered FIRST for each primary
 * adapter options identity (first registration wins, so the facade's own registration is ignored),
 * it saves the internal-only `originalError` third argument and delegates unchanged to the facade's
 * own same-capture read confirmer. No executor/public/HTTP/observer hook.
 */
export function errorReferenceCapture() {
	let saved: object[] = [];
	/** The delegated same-facade confirmation's own settled outcome, per outward call. */
	let outcomes: ({ result: unknown } | { error: unknown })[] = [];
	let delegate: ((tenantId: string, predicate: never) => Promise<unknown>) | undefined;
	return {
		register(adapters: Record<string, unknown>) {
			for (const adapter of Object.values(adapters))
				registerInheritedCorruptionConfirmation(
					getPostgresAdapterAuthority(adapter as never).options,
					async (tenantId, predicate, originalError) => {
						saved.push(originalError);
						if (!delegate) throw new Error("capture delegate not bound");
						try {
							const result = await delegate(tenantId, predicate as never);
							outcomes.push({ result });
							return result;
						} catch (error) {
							outcomes.push({ error });
							throw error;
						}
					},
				);
		},
		bind(control: object) {
			delegate = postgresHierarchyControlReadConfirmerOf(control) as typeof delegate;
			if (!delegate) throw new Error("missing facade read confirmer");
		},
		/** Reset before EACH outward call. */
		reset() {
			saved = [];
			outcomes = [];
		},
		saved: () => saved,
		outcomes: () => outcomes,
	};
}
export type ErrorReferenceCapture = ReturnType<typeof errorReferenceCapture>;

export async function setup(
	options: {
		readonly inheriting?: boolean;
		readonly uuidTenant?: boolean;
		readonly recursiveFolders?: boolean;
		readonly errorCapture?: ErrorReferenceCapture;
	} = {},
) {
	if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
	const tenant = options.uuidTenant ? TENANT_UUID : "t1";
	const inheriting = options.inheriting;
	const setupErrorCapture = options.errorCapture;
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `rb_ctl_${suffix}`;
	const sql = new Bun.SQL({ url: postgresTestUrl, max: 2 });
	const q = (text: string, values: unknown[] = []) => sql.unsafe(text, values as never);
	await q(`CREATE SCHEMA "${schema}"`);
	await q(`SET search_path TO "${schema}", pg_catalog`);
	for (const table of [...TYPES, "tenant_admin"])
		await q(`CREATE TABLE "${schema}"."${table}" (workspace_id ${options.uuidTenant && table !== "tenant_admin" ? "uuid" : "text"} NOT NULL,
  id text NOT NULL, version text NOT NULL, incarnation text NOT NULL DEFAULT '1', PRIMARY KEY (workspace_id, id))`);
	await q(`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	const descriptors = Object.fromEntries(
		TYPES.map((type) => [
			type,
			{
				resourceType: type,
				table: [schema, type] as const,
				sharingTablePrefix: `rb${type.slice(0, 2)}_${suffix}`,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				...(options.uuidTenant ? { tenantSqlType: "uuid" as const } : {}),
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type, id: String(row.id) }, [], {}),
			},
		]),
	) as unknown as Record<
		(typeof TYPES)[number],
		Parameters<typeof createResourceSharingMigrations>[0]
	>;
	for (const type of TYPES)
		for (const migration of createResourceSharingMigrations(descriptors[type]))
			await q(migration.sql);
	const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
	const tables = hierarchyControlTables(profile);
	const policyStoreConfig = Object.freeze({ schema, tablePrefix: "rolebook" });
	const bootstrapProvider = createPostgresBootstrapIntegrity({
		profile,
		policyStore: policyStoreConfig,
		descriptor: {
			resourceType: "tenant_admin",
			schema,
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	});
	for (const migration of createPolicyStoreMigrations()) await q(migration.sql);
	for (const migration of createPolicyCatalogRegistrationMigrations({
		policyStore: policyStoreConfig,
		profiles: [profile],
	}))
		await q(migration.sql);
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog`,
	});
	const trace = tracePool(pool);
	const executor = createPgExecutor(pool);
	const setIdentity = async (
		id: string,
		assignments: readonly [string, string, string][],
		eligible = true,
	) =>
		q(
			`INSERT INTO "${schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, $3, 1, $4::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET eligible = EXCLUDED.eligible,
  revision = "${schema}".identity_projection.revision + 1, assignments = EXCLUDED.assignments`,
			[
				tenant,
				id,
				eligible,
				JSON.stringify(
					assignments.map(([role, type, scopeId]) => ({
						subject: user(id),
						role,
						scope: { resource: ref(type, scopeId), appliesTo: "self" },
					})),
				),
			],
		);
	await setIdentity("alice", [
		["tenant_operator", "tenant_admin", "admin"],
		["space_admin", "workspace", "w1"],
	]);
	await setIdentity("bob", []);
	await setIdentity("nora", [
		["tenant_operator", "tenant_admin", "admin"],
		["tenant_no_enroll", "tenant_admin", "admin"],
	]);
	await setIdentity("erin", [["tenant_operator", "tenant_admin", "admin"]], false);
	await q(
		`INSERT INTO "${schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
		[tenant],
	);
	const store = createPostgresPolicyStore({ executor, schema });
	const deployedPolicy = options.recursiveFolders
		? definePolicy({
				version: "1",
				resources: { ...resources, folder: { ...resources.folder, recursive: true } },
				roles: {
					...roles,
					folder_viewer: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "document:read" }],
					},
				},
			} as never)
		: policy;
	expect(await publish(store, deployedPolicy)).toMatchObject({
		status: "activated",
		generation: "1",
	});
	const resourceConfig = (type: string, adapter: unknown) => ({
		...sharingConfig(type, adapter),
		...(inheriting && { inheritance: "ancestors" }),
	});
	const bound = bindHierarchyCommandConfiguration(
		deployedPolicy,
		Object.fromEntries(TYPES.map((type) => [type, resourceConfig(type, {})])) as never,
		commandMap as never,
	);
	const deployment = async (
		epoch: string,
		lookalikeType?: string,
		registerCapture = false,
		changeManagement = false,
		configurationLabel = "config-1",
	) => {
		const generation = hierarchyCommandConfigurationGeneration(configurationLabel, bound);
		const projection = createPostgresLocalIdentityProjection({
			table: [schema, "identity_projection"],
		});
		const lookalike = createPostgresLocalIdentityProjection({
			table: [schema, "identity_projection"],
		});
		const adapters = Object.fromEntries(
			TYPES.map((type) => {
				const own = type === lookalikeType ? lookalike : projection;
				const adapter = createPostgresSharingAdapter({
					executor,
					resource: descriptors[type],
					lockEligibleSubjects: own.lockEligibleSubjects,
					fencePolicy: createPostgresPolicyFence({ schema }),
				});
				configurePostgresAdapterHierarchyReads(adapter, {
					authorityEpoch: epoch,
					configurationGeneration: generation,
					identity: own.identity,
					fences: own,
					bootstrap: bootstrapProvider,
				});
				return [type, adapter];
			}),
		);
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: deployedPolicy,
				resources: Object.fromEntries(
					TYPES.map((type) => {
						const config = resourceConfig(type, adapters[type]);
						return [
							type,
							changeManagement
								? { ...config, management: { ...config.management, inspect: `${type}:read` } }
								: config,
						];
					}),
				) as never,
			}),
			identity: remote,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			policyStore: store,
		});
		const options = {
			sharing,
			policy: deployedPolicy,
			commands: commandMap,
			bootstrap: bootstrapProvider,
			authorityEpoch: epoch,
			configurationGeneration: generation,
		} as never;
		const capture = registerCapture && lookalikeType === undefined ? setupErrorCapture : undefined;
		capture?.register(adapters);
		const control =
			lookalikeType === undefined
				? createPostgresHierarchyControl(options)
				: (undefined as unknown as ReturnType<typeof createPostgresHierarchyControl>);
		capture?.bind(control);
		return { options, control, sharing, adapters };
	};
	const primary = await deployment(EPOCH, undefined, true);
	const control = primary.control;
	const operations = postgresHierarchyControlOperations(control);
	if (!operations) throw new Error("missing operations");
	const as = (id: string, facade = control) =>
		facade.forTenant({ tenantId: tenant, actor: user(id) });
	const one = async (text: string, values: unknown[] = []) =>
		(await q(text, values))[0] as Record<string, unknown> | undefined;
	const admission = () =>
		one(
			`SELECT state, resumes_state, lifecycle_generation::text AS lifecycle, authority_epoch, receipt_digest,
  receipt_bootstrap_digest, inheriting_types, policy_generation::text AS policy_generation, quarantine_reason
FROM ${tables.admission} WHERE tenant_id = $1`,
			[tenant],
		);
	const receipts = async () =>
		q(
			`SELECT idempotency_key, operation, result_kind, authority_epoch FROM ${tables.controlReceipt} WHERE tenant_id = $1 ORDER BY created_at, idempotency_key`,
			[tenant],
		);
	const barrier = () =>
		one(
			`SELECT revision::text AS revision, enrollment_lifecycle::text AS mark FROM ${tables.barrier} WHERE tenant_id = $1`,
			[tenant],
		);
	const header = () => q(`SELECT state, codec FROM ${tables.tenantKeyCodec}`);
	const activateTenant = async () => {
		expect(await as("alice").enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
			status: "enrolled",
		});
		expect(await operations.runInventoryBatch(tenant)).toEqual({ status: "complete" });
		expect(await as("alice").activate({ idempotencyKey: "activate-1" })).toMatchObject({
			status: "activated",
		});
	};
	const close = async () => {
		await pool.end();
		await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		await sql.close();
	};
	return {
		sql,
		q,
		schema,
		tenant,
		tables,
		store,
		trace,
		pool,
		executor,
		control,
		primary,
		bootstrapProvider,
		profile,
		policyStoreConfig,
		descriptors,
		folderMemberTable: `"${schema}"."${descriptors.folder.sharingTablePrefix}_rolebook_member"`,
		deployment,
		operations,
		as,
		admission,
		receipts,
		barrier,
		header,
		activateTenant,
		close,
	};
}

export async function refusal(promise: Promise<unknown>, reason: string) {
	const error = await promise.then(
		(value) => ({ resolved: value }),
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(HierarchyUnavailableError);
	expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason });
}
