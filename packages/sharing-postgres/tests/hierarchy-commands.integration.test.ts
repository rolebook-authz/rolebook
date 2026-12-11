/**
 * The HELD hierarchy command facade (`hierarchy-command-api-v3.md`) on real PostgreSQL: create /
 * delete / move as the enrolled lifecycle entries, with the full R6 order, the closed action
 * matrix, the bootstrap authority, the actor-bound replay, rollback of every non-applied outcome,
 * the DS move proof, registry family equality, the common seal and the protocol-1 floor.
 *
 * TEST SETUP NOTE: initial resources are initialized flat and linked through the internal store
 * fixture API before the commands run (the store API is never a public command).
 */
import { expect, test } from "bun:test";
import { canonicalPolicyJson, definePolicy, trustedResource } from "@rolebook/core";
import { createSharing, type GovernanceCommand } from "@rolebook/sharing";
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
	mutationTransactionPort,
	runHierarchyCommand,
} from "@rolebook/sharing/internal/transaction-runtime";
import { governanceMembershipWitnessId } from "@rolebook/sharing/internal/transaction-runtime";
import {
	bindHierarchyCommandConfiguration,
	captureLocalIdentity,
	hierarchyCommandConfigurationGeneration,
	hierarchyTypeGraph,
	validateProtocol1IssuerFacts,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createPostgresHierarchyCommands,
	postgresHierarchyAuthorityOf,
} from "../src/hierarchy-commands.js";
import { configurePostgresAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import {
	createPostgresHierarchyStore,
	HIERARCHY_CONTROL_PREFIX,
	hierarchyControlTables,
} from "../src/hierarchy-store.js";
import {
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "../src/index.js";
import {
	createPostgresLocalIdentityProjection,
	postgresLocalProjectionIssuer,
} from "../src/local-identity-projection.js";
import { createPgExecutor, type PgPoolSource } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { quoteIdentifier } from "../src/schema.js";
import { type SerializablePostgresTransaction, withSerializableRetry } from "../src/sql.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const TENANT = "t1";
const EPOCH = "epoch-1";
const user = (id: string) => ({ type: "user", id });
const ref = (type: string, id: string) => ({ type, id });

const structural = ["read", "manage", "create", "add", "remove", "delete", "move"];
const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "enroll", "activate", "release", "repair"],
		},
		workspace: { actions: structural },
		folder: { parent: "workspace", actions: structural },
		document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
		extra: { actions: ["read", "manage"] },
	},
	roles: {
		tenant_operator: {
			scope: "tenant_admin",
			rules: [{ effect: "allow", permission: "tenant_admin:*" }],
		},
		tenant_blocked: {
			scope: "tenant_admin",
			rules: [{ effect: "deny", permission: "tenant_admin:root_create" }],
		},
		space_admin: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:*" },
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		doc_blocker: { scope: "workspace", rules: [{ effect: "deny", permission: "document:read" }] },
		workspace_owner: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "workspace:manage" },
			],
		},
		workspace_viewer: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		// Reaches documents below a folder (DS-2 applies to it at an inheriting scope).
		folder_reader: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		// Carries a deny (DS-4: lifting it is owner recovery only).
		folder_restricted: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "deny", permission: "document:read" },
			],
		},
		// Reaches documents AND carries a deny for one reaching permission (DS-2 step 3 on the
		// planned post-state row).
		folder_mixed: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:*" },
				{ effect: "deny", permission: "document:delete" },
			],
		},
		document_owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:manage" },
			],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		extra_owner: { scope: "extra", rules: [{ effect: "allow", permission: "extra:manage" }] },
		extra_viewer: { scope: "extra", rules: [{ effect: "allow", permission: "extra:read" }] },
	},
});
const graph = hierarchyTypeGraph(policy.resources);
const commandMap = {
	bootstrap: {
		type: "tenant_admin",
		actions: {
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
const sharingConfig = (type: string, adapter: unknown, members = `${type}:manage`) => ({
	adapter,
	allowLeave: type === "folder" || type === "document",
	memberRoles:
		type === "folder"
			? {
					viewer: "folder_viewer",
					reader: "folder_reader",
					restricted: "folder_restricted",
					mixed: "folder_mixed",
				}
			: { viewer: `${type}_viewer` },
	ownershipRole: `${type}_owner`,
	actions: { read: `${type}:read` },
	management: { members, invitations: `${type}:manage`, ownership: `${type}:manage` },
});
const TYPES = ["workspace", "folder", "document", "extra"] as const;

async function publish(store: PolicyStore, version: ReturnType<typeof definePolicy>) {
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

type Assignment = {
	readonly role: string;
	readonly scope: readonly [string, string];
	readonly appliesTo: "self" | "descendants";
};
const assign = (role: string, type: string, id: string, appliesTo: "self" | "descendants") =>
	({ role, scope: [type, id], appliesTo }) as Assignment;
const admin = [
	assign("tenant_operator", "tenant_admin", "admin", "self"),
	assign("space_admin", "workspace", "w1", "self"),
	assign("space_admin", "workspace", "w1", "descendants"),
	assign("space_admin", "workspace", "w2", "self"),
	assign("space_admin", "workspace", "w2", "descendants"),
];

/** A generic/remote identity that is never consulted by a command (it throws). */
const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("remote directory unavailable");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

/** B3 fixture: the `document` family keyed by a uuid column (d1 is then this uuid). */
const D1_UUID = "44444444-4444-4444-8444-444444444444";
/** Codec v3 fixture: the canonical uuid tenant key (letters so an uppercase alias differs). */
const TENANT_UUID = "5555abcd-5555-4555-8555-55555555abcd";

async function setup(
	options: {
		readonly omitExtra?: boolean;
		/**
		 * Also enroll the registered, declared, non-command `extra` family (the command map, its
		 * digest and the configuration generation are unchanged: `extra` is not a command type).
		 */
		readonly enrollExtra?: boolean;
		readonly label?: string;
		readonly uuidDocuments?: boolean;
		/** Codec v3 fixture: every resource table keyed by a uuid TENANT column (canonical key). */
		readonly uuidTenant?: boolean;
		/**
		 * C0-3: the policy published, enrolled, activated and used by the default facade (default
		 * `policy`). A stale facade is built explicitly with `facadeFor(..., { policy })`.
		 */
		readonly activePolicy?: typeof policy;
	} = {},
) {
	const active = options.activePolicy ?? policy;
	const activeGraph = hierarchyTypeGraph(active.resources);
	if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
	const tenant = options.uuidTenant ? TENANT_UUID : TENANT;
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `rb_cmd_${suffix}`;
	const sql = new Bun.SQL({ url: postgresTestUrl, max: 2 });
	const q = (text: string, values: unknown[] = []) => sql.unsafe(text, values as never);
	const D1 = options.uuidDocuments ? D1_UUID : "d1";
	await q(`CREATE SCHEMA "${schema}"`);
	await q(`SET search_path TO "${schema}", pg_catalog`);
	for (const table of [...TYPES, "tenant_admin"])
		await q(`CREATE TABLE "${schema}"."${table}" (workspace_id ${options.uuidTenant && table !== "tenant_admin" ? "uuid" : "text"} NOT NULL,
  id ${options.uuidDocuments && table === "document" ? "uuid" : "text"} NOT NULL,
  version text NOT NULL, incarnation text NOT NULL DEFAULT '1', PRIMARY KEY (workspace_id, id))`);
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
				...(options.uuidDocuments && type === "document"
					? { resourceSqlType: "uuid" as const }
					: {}),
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
	// The profile's ONE first-party bootstrap integrity provider (supplement §1), shared by the read
	// configurations, the owning store (enrollment/activation) and the command facade.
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
	const executor = createPgExecutor(pool);
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const identities = new Map<string, readonly Assignment[]>();
	const setIdentity = async (
		id: string,
		assignments: readonly Assignment[],
		extra: { eligible?: boolean; expiresAt?: string | null } = {},
	) => {
		identities.set(id, assignments);
		const json = assignments.map((item) => ({
			subject: user(id),
			role: item.role,
			scope: { resource: ref(item.scope[0], item.scope[1]), appliesTo: item.appliesTo },
		}));
		await q(
			`INSERT INTO "${schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, $3, 1, $4::text::jsonb, '[]'::jsonb, '{}'::jsonb, $5::timestamptz)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET eligible = EXCLUDED.eligible,
  revision = "${schema}".identity_projection.revision + 1, assignments = EXCLUDED.assignments,
  expires_at = EXCLUDED.expires_at`,
			[tenant, id, extra.eligible ?? true, JSON.stringify(json), extra.expiresAt ?? null],
		);
	};
	await setIdentity("owner", []);
	await setIdentity("alice", admin);
	await setIdentity("bob", []);
	await setIdentity("carol", [...admin, assign("doc_blocker", "workspace", "w1", "descendants")]);
	await setIdentity("dave", [...admin, assign("tenant_blocked", "tenant_admin", "admin", "self")]);
	await setIdentity("frank", admin.slice(1));
	await setIdentity("erin", admin, { eligible: false });
	const bound = bindHierarchyCommandConfiguration(
		active,
		Object.fromEntries(TYPES.map((type) => [type, sharingConfig(type, {})])) as never,
		commandMap as never,
	);
	const generation = hierarchyCommandConfigurationGeneration(options.label ?? "config-1", bound);
	const adapters = Object.fromEntries(
		TYPES.map((type) => {
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptors[type],
				lockEligibleSubjects: projection.lockEligibleSubjects,
				fencePolicy: createPostgresPolicyFence({ schema }),
			});
			configurePostgresAdapterHierarchyReads(adapter, {
				authorityEpoch: EPOCH,
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap: bootstrapProvider,
			});
			return [type, adapter];
		}),
	) as Record<(typeof TYPES)[number], ReturnType<typeof createPostgresSharingAdapter>>;
	const store = createPostgresPolicyStore({ executor, schema });
	expect(await publish(store, active)).toMatchObject({ status: "activated", generation: "1" });
	const resources = Object.fromEntries(
		TYPES.filter((type) => !(options.omitExtra && type === "extra")).map((type) => [
			type,
			sharingConfig(type, adapters[type]),
		]),
	);
	const sharingFor = (definitionResources: typeof resources) =>
		createVersionedSharing({
			definition: defineSharing({ policy: active, resources: definitionResources as never }),
			identity: remote,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			policyStore: store,
		});
	const sharing = await sharingFor(resources);
	// Flat initialization before enrollment; the bootstrap row is application-owned.
	const initial: [string, string, string][] = [
		["workspace", "w1", "owner"],
		["workspace", "w2", "owner"],
		["folder", "f1", "bob"],
		["folder", "f2", "owner"],
		["folder", "f3", "owner"],
		["document", D1, "owner"],
	];
	for (const [type, id, owner] of initial) {
		await q(`INSERT INTO "${schema}"."${type}" (workspace_id, id, version) VALUES ($1, $2, 'v1')`, [
			tenant,
			id,
		]);
		expect(
			await adapters[type as (typeof TYPES)[number]].initializeResource({
				tenantId: tenant,
				resourceId: id,
				owner: user(owner),
				actor: user(owner),
				occurredAt: new Date(),
			}),
		).toBe("applied");
	}
	await q(
		`INSERT INTO "${schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
		[tenant],
	);
	const hierarchy = createPostgresHierarchyStore({
		resources: Object.values(descriptors),
		executor,
		profile,
		policyStore: policyStoreConfig,
		bootstrap: bootstrapProvider,
	});
	await hierarchy.enroll(activeGraph, {
		tenantId: tenant,
		authorityEpoch: EPOCH,
		configurationGeneration: generation,
		policyGeneration: "1",
		tenantRolesRevision: "0",
		enrolledTypes: options.enrollExtra
			? ["document", "extra", "folder", "workspace"]
			: ["document", "folder", "workspace"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	});
	const activation = {
		tenantId: tenant,
		authorityEpoch: EPOCH,
		policy: active,
		graph: activeGraph,
		inheritingTypes: ["document", "folder"],
		configurations: (type: string) =>
			(TYPES as readonly string[]).includes(type)
				? {
						memberRoles:
							type === "folder"
								? {
										viewer: "folder_viewer",
										reader: "folder_reader",
										restricted: "folder_restricted",
										mixed: "folder_mixed",
									}
								: { viewer: `${type}_viewer` },
						ownershipRole: `${type}_owner`,
					}
				: undefined,
		relations: TYPES.map((type) => ({
			resourceType: type,
			sharingTablePrefix: descriptors[type].sharingTablePrefix,
		})),
		configurationGeneration: generation,
		expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
	};
	expect(await hierarchy.inventoryBatch(activation as never)).toMatchObject({ status: "complete" });
	const buildingState = { authorityEpoch: EPOCH, states: ["building"] as const };
	for (const [target, parent] of [
		[ref("workspace", "w1"), null],
		[ref("workspace", "w2"), null],
		[ref("folder", "f1"), ref("workspace", "w1")],
		[ref("folder", "f2"), ref("workspace", "w1")],
		[ref("folder", "f3"), ref("workspace", "w2")],
		[
			ref("document", D1),
			activeGraph.parentOf("document") === "workspace"
				? ref("workspace", "w1")
				: ref("folder", "f1"),
		],
	] as const)
		// A seed edge the ACTIVE policy does not declare is skipped (C0-3 G2 re-parents documents).
		if (parent === null || activeGraph.parentOf(target.type) === parent.type)
			expect(
				await hierarchy.structure(activeGraph, tenant, buildingState, {
					kind: "create",
					target,
					parent,
				}),
			).toMatchObject({ status: "applied" });
	expect(await hierarchy.activate(activation as never)).toMatchObject({ status: "activated" });
	const facadeFor = (instance: typeof sharing, overrides: Record<string, unknown> = {}) =>
		createPostgresHierarchyCommands({
			sharing: instance,
			policy: active,
			commands: commandMap as never,
			bootstrap: bootstrapProvider,
			authorityEpoch: EPOCH,
			configurationGeneration: generation,
			...overrides,
		} as never);
	const commands = facadeFor(sharing);
	const as = (id: string) => commands.forTenant({ tenantId: tenant, actor: user(id) });
	const revisionOf = async (type: string, id: string) => {
		const [row] = await q(
			`SELECT version, rolebook_sharing_revision::text AS revision FROM "${schema}"."${type}" WHERE workspace_id = $1 AND id = $2`,
			[tenant, id],
		);
		return row as { version: string; revision: string } | undefined;
	};
	/** Every durable effect a rolled-back command must leave unchanged. */
	const snapshot = async () => ({
		h: await q(`SELECT tenant_id, revision::text FROM ${quote(tables.hierarchyTenant)}`),
		links: await q(
			`SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision::text FROM ${quote(tables.link)} ORDER BY 1, 2`,
		),
		p: await q(
			`SELECT tenant_id, subject_type, subject_id, generation::text FROM ${quote(tables.principalGeneration)} ORDER BY 1, 2, 3`,
		),
		rows: await Promise.all(
			TYPES.map((type) => q(`SELECT id, version FROM "${schema}"."${type}" ORDER BY id`)),
		),
		owners: await Promise.all(
			TYPES.map((type) =>
				q(
					`SELECT resource_id, subject_id, incarnation_id FROM "${schema}"."${descriptors[type].sharingTablePrefix}_rolebook_owner" ORDER BY 1`,
				),
			),
		),
	});
	const insertRow = (type: string, id: string) => async (tx: SerializablePostgresTransaction) => {
		await tx.query(
			`INSERT INTO "${schema}"."${type}" (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
			[tenant, id],
		);
		return "applied" as const;
	};
	const deleteRow = (type: string, id: string) => async (tx: SerializablePostgresTransaction) => {
		await tx.query(`DELETE FROM "${schema}"."${type}" WHERE workspace_id = $1 AND id = $2`, [
			tenant,
			id,
		]);
		return "applied" as const;
	};
	return {
		D1,
		hierarchy,
		activeGraph,
		schema,
		sql,
		q,
		tables,
		descriptors,
		store,
		sharing,
		sharingFor,
		resources,
		commands,
		facadeFor,
		as,
		setIdentity,
		revisionOf,
		snapshot,
		insertRow,
		deleteRow,
		generation,
		executor,
		pool,
		projection,
		bootstrapProvider,
		policyStoreConfig,
		profile,
		tenant,
		async close() {
			await pool.end();
			await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			await sql.close();
		},
	};
}

function quote(name: Parameters<typeof quoteIdentifier>[0]): string {
	return quoteIdentifier(name);
}

const refusal = (promise: Promise<unknown>) =>
	promise.then(
		(value) => ({ resolved: value }),
		(reason: unknown) => reason,
	);

/**
 * C0-1 (command-failure classification): a THROWN tenant-level hierarchy unavailability now
 * escapes `execute` unchanged instead of becoming a returned `{ ok: false }` result. Assert the
 * typed error, its code AND its exact reason at that one call site. A returned adapter
 * `invalid(hierarchy_unavailable)` stays a result assertion; nothing here is a blanket replacement.
 */
async function expectHierarchyRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
	const error = await refusal(promise);
	expect(error).toBeInstanceOf(HierarchyUnavailableError);
	expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason });
}

postgresTest(
	"codec v3: a uuid-tenant command facade refuses alias/malformed tenants before any SQL, callback or effect; canonical applies",
	async () => {
		const fx = await setup({ uuidTenant: true });
		try {
			// The profile bound uuid on the real first enrollment through the store.
			expect(await fx.q(`SELECT state, codec FROM ${quote(fx.tables.tenantKeyCodec)}`)).toEqual([
				{ state: "bound", codec: "uuid" },
			]);
			const trace = tracePool(fx.pool);
			const before = await fx.snapshot();
			let callbacks = 0;
			const create = (tenantId: string) =>
				fx.commands.forTenant({ tenantId, actor: user("alice") }).create({
					resource: ref("folder", "f-codec"),
					parent: ref("workspace", "w1"),
					occurredAt: new Date(),
					createResource: async (tx) => {
						callbacks += 1;
						return fx.insertRow("folder", "f-codec")(tx);
					},
				});
			trace.statements.length = 0;
			for (const alias of [
				fx.tenant.toUpperCase(),
				`{${fx.tenant}}`,
				fx.tenant.replaceAll("-", ""),
				"not-a-uuid",
			]) {
				// Refused synchronously at the facade boundary: before B, policy, identity, bootstrap,
				// callback or any effect — zero statements on the pool.
				expect(() => create(alias)).toThrow("canonical tenant key");
			}
			expect(trace.statements).toEqual([]);
			expect(callbacks).toBe(0);
			expect(await fx.snapshot()).toEqual(before);
			// The canonical key is served normally (positive control: same command applies).
			expect(await create(fx.tenant)).toMatchObject({ status: "applied" });
			expect(callbacks).toBe(1);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"create / move / delete apply through the facade with real Core decisions",
	async () => {
		const fx = await setup();
		try {
			// Create d2 under f1: a fresh incarnation minted by the adapter, owner = actor.
			expect(
				await fx.as("alice").create({
					resource: ref("document", "d2"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "d2"),
				}),
			).toMatchObject({ status: "applied" });
			const [owner] = await fx.q(
				`SELECT subject_id, incarnation_id FROM "${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_owner" WHERE resource_id = 'd2'`,
			);
			expect(owner).toMatchObject({ subject_id: "alice" });
			// Move d1 f1 → f2 (common ancestor w1; descendants allow over Π(document)).
			const d1 = await fx.revisionOf("document", "d1");
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toMatchObject({ status: "applied" });
			const [link] = await fx.q(
				`SELECT parent_id FROM ${quote(fx.tables.link)} WHERE resource_id = 'd1'`,
			);
			expect(link).toMatchObject({ parent_id: "f2" });
			// Disjoint move (w1 → w2 tree): the allow sits on a pre-move ancestor AND rootPlacement.
			const moved = await fx.revisionOf("document", "d1");
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f3"),
					expectedResourceVersion: moved?.version ?? "",
					expectedSharingRevision: moved?.revision ?? "",
				}),
			).toMatchObject({ status: "applied" });
			// Root create needs the bootstrap rootCreate action.
			expect(
				await fx.as("alice").create({
					resource: ref("workspace", "w3"),
					parent: null,
					occurredAt: new Date(),
					createResource: fx.insertRow("workspace", "w3"),
				}),
			).toMatchObject({ status: "applied" });
			// Lifecycle-coupled delete of d2, then an actor-bound replay answers already_applied.
			const d2 = await fx.revisionOf("document", "d2");
			const remove = {
				resource: ref("document", "d2"),
				expectedResourceVersion: d2?.version ?? "",
				expectedSharingRevision: d2?.revision ?? "",
				idempotencyKey: "delete-d2",
				idempotencyFingerprint: "fp-1",
				occurredAt: new Date(),
				deleteResource: fx.deleteRow("document", "d2"),
			};
			expect(await fx.as("alice").delete(remove)).toMatchObject({ status: "applied" });
			expect(await fx.q(`SELECT 1 FROM "${fx.schema}".document WHERE id = 'd2'`)).toHaveLength(0);
			const before = await fx.snapshot();
			expect(await fx.as("alice").delete(remove)).toEqual({ status: "already_applied" });
			// Another actor (or fingerprint) never sees the record: the uniform denial.
			expect(await fx.as("frank").delete(remove)).toEqual({ status: "denied" });
			expect(
				await fx.as("alice").delete({ ...remove, idempotencyFingerprint: "fp-other" }),
			).toEqual({ status: "denied" });
			expect(await fx.snapshot()).toEqual(before);
			// A deleted key may be created again as a NEW incarnation.
			expect(
				await fx.as("alice").create({
					resource: ref("document", "d2"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "d2"),
				}),
			).toMatchObject({ status: "applied" });
			const [again] = await fx.q(
				`SELECT incarnation_id FROM "${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_owner" WHERE resource_id = 'd2'`,
			);
			expect((again as { incarnation_id: string }).incarnation_id).not.toBe(
				(owner as { incarnation_id: string }).incarnation_id,
			);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"denials, refusals and replays roll back H, P, links, heights and application effects",
	async () => {
		const fx = await setup();
		try {
			const before = await fx.snapshot();
			let called = 0;
			const counted = (type: string, id: string) => {
				const insert = fx.insertRow(type, id);
				return async (tx: SerializablePostgresTransaction) => {
					called += 1;
					return insert(tx);
				};
			};
			// Owner of f1 without folder:create (no owner exemption).
			expect(
				await fx.as("bob").create({
					resource: ref("document", "dx"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: counted("document", "dx"),
				}),
			).toEqual({ status: "denied" });
			// Root create without rootCreate; and an identity deny on the bootstrap row wins.
			for (const actor of ["frank", "dave"])
				expect(
					await fx.as(actor).create({
						resource: ref("workspace", "wx"),
						parent: null,
						occurredAt: new Date(),
						createResource: counted("workspace", "wx"),
					}),
				).toEqual({ status: "denied" });
			// A well-formed locally ineligible actor is the ordinary denial; an actor with no local
			// identity row has no complete evidence (identity_unavailable), as on inherited reads.
			const make = (actor: string) =>
				fx.as(actor).create({
					resource: ref("document", "dx"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: counted("document", "dx"),
				});
			expect(await make("erin")).toEqual({ status: "denied" });
			expect(await refusal(make("nobody"))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
			// Missing parent: the same denial.
			expect(
				await fx.as("alice").create({
					resource: ref("document", "dx"),
					parent: ref("folder", "nope"),
					occurredAt: new Date(),
					createResource: counted("document", "dx"),
				}),
			).toEqual({ status: "denied" });
			// Structural refusal AFTER passing the ordinary checks: f1 has a child.
			const f1 = await fx.revisionOf("folder", "f1");
			expect(
				await fx.as("alice").delete({
					resource: ref("folder", "f1"),
					expectedResourceVersion: f1?.version ?? "",
					expectedSharingRevision: f1?.revision ?? "",
					idempotencyKey: "del-f1",
					idempotencyFingerprint: "fp",
					occurredAt: new Date(),
					deleteResource: fx.deleteRow("folder", "f1"),
				}),
			).toEqual({ status: "refused", refusal: "hierarchy_not_leaf" });
			// Stale expected version is a named conflict only after the ordinary checks.
			const d1 = await fx.revisionOf("document", "d1");
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: "stale",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "conflict" });
			expect(
				await fx.as("bob").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: "stale",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "denied" });
			// Moving to the current parent is a no-op refusal, never a shortcut.
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f1"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "refused", refusal: "hierarchy_exists" });
			// An actor deny anywhere for Π(document) forbids the move (conservative DS proof).
			expect(
				await fx.as("carol").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "denied" });
			// Disjoint move without rootPlacement is denied.
			expect(
				await fx.as("frank").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f3"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "denied" });
			// Callback faults abort the whole command.
			await expect(
				fx.as("alice").create({
					resource: ref("document", "dy"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: async () => {
						throw new Error("application failure");
					},
				}),
			).rejects.toThrow("application failure");
			await expect(
				fx.as("alice").create({
					resource: ref("document", "dy"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: async () => "skipped" as never,
				}),
			).rejects.toThrow("did not report an applied insert");
			// A callback that pre-writes a grant for the new key is never adopted.
			await expect(
				fx.as("alice").create({
					resource: ref("document", "dy"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: async (tx) => {
						await insert(fx, tx, "dy");
						await tx.query(
							`INSERT INTO "${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ($1, 'dy', 'user', 'bob', 'viewer', now(), 'user', 'alice')`,
							[TENANT],
						);
						return "applied";
					},
				}),
			).rejects.toThrow("wrote Sharing state");
			expect(called).toBe(0);
			expect(await fx.snapshot()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

async function insert(
	fx: Awaited<ReturnType<typeof setup>>,
	tx: SerializablePostgresTransaction,
	id: string,
) {
	await tx.query(
		`INSERT INTO "${fx.schema}".document (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
		[TENANT, id],
	);
}

postgresTest(
	"no delete→create adoption: existing link, unlinked remnant or prewritten Sharing row refuses",
	async () => {
		const fx = await setup();
		try {
			const create = (id: string) =>
				fx.as("alice").create({
					resource: ref("document", id),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", id),
				});
			// The surviving incarnation d1 cannot be "re-created" elsewhere.
			expect(await create("d1")).toEqual({ status: "refused", refusal: "hierarchy_exists" });
			// An unlinked application row created outside the entry is not fresh.
			await fx.q(
				`INSERT INTO "${fx.schema}".document (workspace_id, id, version) VALUES ($1, 'rem', 'v1')`,
				[TENANT],
			);
			expect(await create("rem")).toEqual({ status: "refused", refusal: "hierarchy_exists" });
			// A Sharing remnant without an application row cannot exist: the production foreign key
			// rejects the orphan (23503), so no such state is fabricated by dropping it.
			await fx.q(`DELETE FROM "${fx.schema}".document WHERE id = 'rem'`);
			const orphan = await fx
				.q(
					`INSERT INTO "${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ($1, 'ghost', 'user', 'bob', 'viewer', now(), 'user', 'bob')`,
					[TENANT],
				)
				.then(
					() => undefined,
					(error: { errno?: string; code?: string }) => error.errno ?? error.code,
				);
			expect(orphan).toBe("23503");
			// Without the ordinary checks the structural state is never revealed.
			expect(
				await fx.as("bob").create({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "d1"),
				}),
			).toEqual({ status: "denied" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"tenant-level unavailability outranks existence: stale policy, bootstrap, floor, registry",
	async () => {
		const fx = await setup();
		try {
			const d1 = await fx.revisionOf("document", "d1");
			const attempts = (actor = "alice") => [
				() =>
					fx.as(actor).create({
						resource: ref("document", "dz"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "dz"),
					}),
				() =>
					fx.as(actor).create({
						resource: ref("document", "dz"),
						parent: ref("folder", "missing"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "dz"),
					}),
				() =>
					fx.as(actor).move({
						resource: ref("document", "d1"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
					}),
				() =>
					fx.as(actor).move({
						resource: ref("document", "missing"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: "v1",
						expectedSharingRevision: "1",
					}),
			];
			const expectAll = async (match: Record<string, unknown>, actor?: string) => {
				for (const attempt of attempts(actor))
					expect(await refusal(attempt())).toMatchObject(match);
			};
			// Omitted registered family (definition without `extra`): DELEGATION_UNAVAILABLE for every
			// command, existing or missing target alike.
			const partial = await fx.sharingFor(
				Object.fromEntries(Object.entries(fx.resources).filter(([type]) => type !== "extra")),
			);
			const omitted = fx.facadeFor(partial);
			for (const attempt of [
				() =>
					omitted.forTenant({ tenantId: TENANT, actor: user("alice") }).move({
						resource: ref("document", "d1"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
					}),
				() =>
					omitted.forTenant({ tenantId: TENANT, actor: user("alice") }).move({
						resource: ref("document", "missing"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: "v1",
						expectedSharingRevision: "1",
					}),
			])
				expect(await refusal(attempt())).toMatchObject({
					code: "DELEGATION_UNAVAILABLE",
					reason: "evidence_incomplete",
				});
			// DS overflow: 256 identity assignments exceed the 255 proof budget before any existence.
			await fx.setIdentity("grace", [
				...admin,
				...Array.from({ length: 252 }, (_, index) =>
					assign("workspace_viewer", "workspace", `v${index}`, "self"),
				),
			]);
			for (const target of ["d1", "missing"])
				expect(
					await refusal(
						fx.as("grace").move({
							resource: ref("document", target),
							parent: ref("folder", "f2"),
							expectedResourceVersion: d1?.version ?? "",
							expectedSharingRevision: d1?.revision ?? "",
						}),
					),
				).toMatchObject({ code: "DELEGATION_UNAVAILABLE", reason: "assignment_cap" });
			const unchanged = await fx.snapshot();
			// Bootstrap replaced (new incarnation) or removed: EVERY command, even non-root ones.
			await fx.q(`UPDATE "${fx.schema}".tenant_admin SET incarnation = '2'`);
			await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" }, "erin");
			await fx.q(`DELETE FROM "${fx.schema}".tenant_admin`);
			await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			await fx.q(
				`INSERT INTO "${fx.schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v2', '1')`,
				[TENANT],
			);
			// The bootstrap finding never quarantines the hierarchy.
			const [state] = await fx.q(`SELECT state FROM ${quote(fx.tables.admission)}`);
			expect(state).toMatchObject({ state: "active" });
			// Protocol floor raised (D): commands AND inherited reads refuse before anything else.
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 2`);
			await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "protocol_floor" });
			expect(
				await refusal(
					fx.sharing
						.forTenant({ tenantId: TENANT, actor: user("alice") })
						.authorize({ resource: ref("document", "d1"), action: "read" }),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "protocol_floor" });
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 1`);
			// A newer policy invalidates the receipt: existing and missing targets are identical.
			const next = definePolicy({
				...policy,
				version: "2",
				roles: {
					...policy.roles,
					folder_auditor: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "folder:read" }],
					},
				},
			} as never);
			expect(await publish(fx.store, next)).toMatchObject({ status: "activated" });
			await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
			// Every unavailable outcome after H X rolled back: H, P, links and rows unchanged
			// (only the bootstrap row was replaced by the test itself, outside the snapshot).
			expect(await fx.snapshot()).toEqual(unchanged);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"command map and members remaps are receipt changes; bootstrap with Sharing is refused",
	async () => {
		const fx = await setup();
		try {
			// A remapped management.members changes the digest: construction refuses it against
			// this enrolled generation, and enrollment under the old generation stays unusable.
			const remapped = Object.fromEntries(
				Object.entries(fx.resources).map(([type, value]) => [
					type,
					type === "folder"
						? { ...value, management: { ...value.management, members: "folder:read" } }
						: value,
				]),
			);
			const other = await fx.sharingFor(remapped as typeof fx.resources);
			expect(() => fx.facadeFor(other)).toThrow("configurationGeneration does not bind");
			// A bootstrap type configured for Sharing is refused at construction.
			expect(() =>
				bindHierarchyCommandConfiguration(
					policy,
					{ tenant_admin: sharingConfig("tenant_admin", {}) } as never,
					commandMap as never,
				),
			).toThrow("no Sharing configuration");
			// A changed command map with the old generation label is refused.
			expect(() =>
				fx.facadeFor(fx.sharing, {
					commands: {
						...commandMap,
						types: {
							...commandMap.types,
							document: { delete: "document:delete", move: "document:manage" },
						},
					},
				}),
			).toThrow("configurationGeneration does not bind");
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"construction refuses an invalid command lifetime and a hierarchy type without a first-party PostgreSQL adapter, before any SQL",
	async () => {
		const fx = await setup();
		try {
			const unchanged = await fx.snapshot();
			// The lifetime bound is 1..60000 ms, a safe integer; both edges construct.
			for (const maxLifetimeMs of [0, 60_001, 1.5, Number.NaN, -1])
				expect(() => fx.facadeFor(fx.sharing, { maxLifetimeMs })).toThrow(
					"Invalid hierarchy command lifetime",
				);
			for (const maxLifetimeMs of [1, 60_000])
				expect(() => fx.facadeFor(fx.sharing, { maxLifetimeMs })).not.toThrow();
			// A configured hierarchy type served by anything but the original first-party PostgreSQL
			// adapter is refused: here a fenced wrapper (a copy of that adapter, still policy-fenced so
			// the versioned facade accepts it) — commands need every hierarchy family's own authority.
			const foreign = await fx.sharingFor(
				Object.fromEntries(
					Object.entries(fx.resources).map(([type, value]) => [
						type,
						type === "folder" ? { ...value, adapter: { ...(value.adapter as object) } } : value,
					]),
				) as typeof fx.resources,
			);
			expect(() => fx.facadeFor(foreign)).toThrow(
				"Hierarchy type folder needs a first-party PostgreSQL adapter",
			);
			// Construction is synchronous and statement-free: nothing changed.
			expect(await fx.snapshot()).toEqual(unchanged);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"expiry during a lock wait rolls the whole command back (advancing seal clock)",
	async () => {
		const fx = await setup();
		try {
			const before = await fx.snapshot();
			const expiresAt = new Date(Date.now() + 1_500).toISOString();
			await fx.setIdentity("alice", admin, { expiresAt });
			// An expiring local identity (microsecond instant) is ordinary evidence for reads.
			expect(
				await fx.sharing
					.forTenant({ tenantId: TENANT, actor: user("alice") })
					.authorize({ resource: ref("document", "d1"), action: "read" }),
			).toMatchObject({ allowed: true });
			// Another session holds the bootstrap row: the command waits at R past alice's expiry.
			const holder = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const held = holder.begin(async (tx) => {
				await tx.unsafe(`SELECT 1 FROM "${fx.schema}".tenant_admin FOR UPDATE`);
				await released;
			});
			await Bun.sleep(100);
			const command = fx.as("alice").create({
				resource: ref("document", "late"),
				parent: ref("folder", "f1"),
				occurredAt: new Date(),
				createResource: fx.insertRow("document", "late"),
			});
			await Bun.sleep(2_500);
			release();
			await held;
			await holder.close();
			expect(await refusal(command)).toMatchObject({ name: "ConsistencyUnavailableError" });
			expect(await fx.snapshot()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"DS evidence keeps exact microsecond expiries and every one reaches the seal",
	async () => {
		const fx = await setup();
		try {
			const folderMembers = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			// A live actor membership with a microsecond expiry a day away: accepted exactly.
			await fx.q(
				`INSERT INTO ${folderMembers} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, 'f3', 'user', 'alice', 'viewer', now(), 'user', 'owner', now() + interval '1 day 0.000123 seconds')`,
				[TENANT],
			);
			const d1 = await fx.revisionOf("document", "d1");
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toMatchObject({ status: "applied" });
			// A relied DS row expiring during the command: the seal rejects and everything rolls back.
			await fx.q(
				`INSERT INTO ${folderMembers} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, 'f2', 'user', 'alice', 'viewer', now(), 'user', 'owner', clock_timestamp() + interval '700 milliseconds')`,
				[TENANT],
			);
			const before = await fx.snapshot();
			const moved = await fx.revisionOf("document", "d1");
			const outcome = await refusal(
				fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f1"),
					expectedResourceVersion: moved?.version ?? "",
					expectedSharingRevision: moved?.revision ?? "",
					moveResource: async () => {
						await Bun.sleep(1_000);
						return "applied";
					},
				}),
			);
			expect(outcome).toMatchObject({ name: "ConsistencyUnavailableError" });
			expect(await fx.snapshot()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"concurrency: same-key creates serialize; a revocation racing a command never authorizes it",
	async () => {
		const fx = await setup();
		try {
			const create = () =>
				fx.as("alice").create({
					resource: ref("document", "race"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "race"),
				});
			const results = await Promise.all([create(), create()].map(refusal));
			const statuses = results.map((result) =>
				"resolved" in (result as object)
					? (result as { resolved: { status: string } }).resolved.status
					: (result as { reason?: string }).reason,
			);
			expect(statuses.filter((status) => status === "applied")).toHaveLength(1);
			expect(
				statuses.every((status) =>
					["applied", "refused", "serialization_conflict"].includes(status as string),
				),
			).toBe(true);
			// Revocation in flight: the command blocks on the projection row lock, then the
			// committed revocation wins (retry re-evaluates) — never an allow from revoked identity.
			const holder = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const revoke = holder.begin(async (tx) => {
				await tx.unsafe(
					`UPDATE "${fx.schema}".identity_projection SET assignments = '[]'::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND id = 'alice'`,
					[TENANT],
				);
				await released;
			});
			await Bun.sleep(100);
			const command = fx.as("alice").create({
				resource: ref("document", "revoked"),
				parent: ref("folder", "f1"),
				occurredAt: new Date(),
				createResource: fx.insertRow("document", "revoked"),
			});
			await Bun.sleep(300);
			release();
			await revoke;
			await holder.close();
			const outcome = await refusal(command);
			expect(
				(outcome as { resolved?: { status: string } }).resolved?.status === "denied" ||
					(outcome as { reason?: string }).reason === "serialization_conflict",
			).toBe(true);
			expect(await fx.q(`SELECT 1 FROM "${fx.schema}".document WHERE id = 'revoked'`)).toHaveLength(
				0,
			);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"protocol-1 issuer: custom/wrapped resolvers and lookalike fences refuse construction; foreign facts refuse",
	async () => {
		const fx = await setup();
		try {
			const before = await fx.snapshot();
			const sharingWith = (configuration: Record<string, unknown>) => {
				const resources = Object.fromEntries(
					TYPES.map((type) => {
						const adapter = createPostgresSharingAdapter({
							executor: fx.executor,
							resource: fx.descriptors[type],
							lockEligibleSubjects: fx.projection.lockEligibleSubjects,
							fencePolicy: createPostgresPolicyFence({ schema: fx.schema }),
						});
						configurePostgresAdapterHierarchyReads(adapter, {
							authorityEpoch: EPOCH,
							configurationGeneration: fx.generation,
							bootstrap: fx.bootstrapProvider,
							...configuration,
						} as never);
						return [type, sharingConfig(type, adapter)];
					}),
				);
				return fx.sharingFor(resources as typeof fx.resources);
			};
			// A wrapped resolver (same answers, different object): reads keep working, commands refuse.
			const wrapped = {
				resolveQueryPrincipalInTransaction: (
					input: Parameters<typeof fx.projection.identity.resolveQueryPrincipalInTransaction>[0],
				) => fx.projection.identity.resolveQueryPrincipalInTransaction(input),
			};
			const viaWrapper = await sharingWith({ identity: wrapped });
			expect(
				await viaWrapper
					.forTenant({ tenantId: TENANT, actor: user("alice") })
					.authorize({ resource: ref("document", "d1"), action: "read" }),
			).toMatchObject({ allowed: true });
			expect(() => fx.facadeFor(viaWrapper)).toThrow(
				"registered first-party local projection issuer",
			);
			// The real identity object but independently supplied (lookalike) fences.
			const lookalike = await sharingWith({
				identity: fx.projection.identity,
				fences: {
					lockEligibleSubjects: (input: never) => fx.projection.lockEligibleSubjects(input),
					revalidateAuthorizationFacts: (input: never) =>
						fx.projection.revalidateAuthorizationFacts(input),
				},
			});
			expect(() => fx.facadeFor(lookalike)).toThrow("issuer's own fences");
			// The registered projection itself (with or without its own fences) is accepted.
			expect(fx.facadeFor(await sharingWith({ identity: fx.projection.identity }))).toBeDefined();
			// Same printable descriptor, different projection object: a distinct issuer.
			const other = createPostgresLocalIdentityProjection({
				table: [fx.schema, "identity_projection"],
			});
			expect(postgresLocalProjectionIssuer(other.identity)).not.toBe(
				postgresLocalProjectionIssuer(fx.projection.identity),
			);
			// Facts: the issuer's own resolution passes; a foreign fact class (no graph/lineage/path
			// keys at all), a wrong source or a missing subject fact refuse identity_unavailable.
			const issuer = postgresLocalProjectionIssuer(fx.projection.identity);
			if (!issuer) throw new Error("issuer");
			const local = await withSerializableRetry(fx.executor, async (tx) => {
				const evaluatedAt = new Date().toISOString();
				return captureLocalIdentity(
					await fx.projection.identity.resolveQueryPrincipalInTransaction({
						executor: tx,
						tenantId: TENANT,
						subject: user("alice"),
						evaluatedAt,
					}),
					TENANT,
					user("alice"),
					evaluatedAt,
				);
			});
			if (!local) throw new Error("local");
			expect(() =>
				validateProtocol1IssuerFacts(issuer, TENANT, local.principal, local.revisions),
			).not.toThrow();
			const [fact] = local.principal.authorizationFacts ?? [];
			const withFacts = (facts: unknown[]) =>
				({ ...local.principal, authorizationFacts: facts }) as typeof local.principal;
			for (const facts of [
				[fact, { ...fact, type: "rolebook.custom.reporting-line.v1" }],
				[{ ...fact, type: "rolebook.custom.reporting-line.v1" }],
				[{ ...fact, values: { ...(fact as { values: object }).values, source: "other" } }],
				[fact, fact],
				[],
			])
				expect(() =>
					validateProtocol1IssuerFacts(issuer, TENANT, withFacts(facts), local.revisions),
				).toThrow("identity_unavailable");
			expect(() =>
				validateProtocol1IssuerFacts(issuer, TENANT, local.principal, [
					...local.revisions,
					{ domain: "groupGraph", scope: "x", revision: "1" },
				] as never),
			).toThrow("identity_unavailable");
			expect(await fx.snapshot()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"concurrent cross and opposing moves: every serial outcome is consistent, no partial effects",
	async () => {
		const fx = await setup();
		try {
			// Command types are Sharing-configured (management.members), and defineSharing refuses a
			// recursive Sharing type, so typed edges strictly ascend the acyclic type graph: a
			// cross-move CYCLE is structurally unconstructible in this profile.
			expect(() =>
				defineSharing({
					policy: definePolicy({
						resources: { node: { actions: ["read"], recursive: true } },
						roles: { r: { scope: "node", rules: [{ effect: "allow", permission: "node:read" }] } },
					}),
					resources: { node: sharingConfig("node", fx.resources.folder?.adapter) as never },
				} as never),
			).toThrow("recursive");
			const hRevision = async () =>
				Number(
					(
						(
							await fx.q(`SELECT revision::text AS r FROM ${quote(fx.tables.hierarchyTenant)}`)
						)[0] as {
							r: string;
						}
					).r,
				);
			const move = async (type: string, id: string, parent: [string, string]) => {
				const current = await fx.revisionOf(type, id);
				return fx.as("alice").move({
					resource: ref(type, id),
					parent: ref(parent[0], parent[1]),
					expectedResourceVersion: current?.version ?? "",
					expectedSharingRevision: current?.revision ?? "",
				});
			};
			const status = (value: unknown) =>
				(value as { resolved?: { status: string } }).resolved?.status ??
				(value as { reason?: string }).reason;
			const start = await hRevision();
			// Cross moves of two folders between the two workspaces, on separate connections.
			const cross = (
				await Promise.all(
					[
						move("folder", "f1", ["workspace", "w2"]),
						move("folder", "f3", ["workspace", "w1"]),
					].map(refusal),
				)
			).map(status);
			// Opposing moves of one document to two different parents.
			const opposing = (
				await Promise.all(
					[move("document", "d1", ["folder", "f2"]), move("document", "d1", ["folder", "f3"])].map(
						refusal,
					),
				)
			).map(status);
			for (const outcome of [...cross, ...opposing])
				expect(["applied", "conflict", "serialization_conflict"]).toContain(outcome as string);
			const applied = [...cross, ...opposing].filter((outcome) => outcome === "applied").length;
			expect(applied).toBeGreaterThanOrEqual(2);
			// Exactly one H advance per applied command; heights match a serial execution.
			expect(await hRevision()).toBe(start + applied);
			const links = (await fx.q(
				`SELECT resource_type, resource_id, parent_type, parent_id, subtree_height FROM ${quote(fx.tables.link)}`,
			)) as unknown as {
				resource_type: string;
				resource_id: string;
				parent_type: string | null;
				parent_id: string | null;
				subtree_height: number;
			}[];
			for (const row of links) {
				const children = links.filter(
					(child) => child.parent_type === row.resource_type && child.parent_id === row.resource_id,
				);
				const expected =
					children.length === 0
						? 0
						: 1 + Math.max(...children.map((child) => child.subtree_height));
				expect(row.subtree_height).toBe(expected);
			}
			const d1 = links.find((row) => row.resource_id === "d1");
			expect(["f2", "f3"]).toContain(d1?.parent_id as string);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"policy publication racing a command: the publisher waits on G; afterwards commands refuse",
	async () => {
		const fx = await setup();
		try {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const inCallback = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const insert = fx.insertRow("document", "racing");
			const command = refusal(
				fx.as("alice").create({
					resource: ref("document", "racing"),
					parent: ref("folder", "f1"),
					occurredAt: new Date(),
					createResource: async (tx) => {
						entered();
						await gate;
						return insert(tx);
					},
				}),
			);
			await inCallback;
			const next = definePolicy({
				...policy,
				version: "2",
				roles: {
					...policy.roles,
					folder_auditor: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "folder:read" }],
					},
				},
			} as never);
			let published = false;
			const publication = publish(fx.store, next).then((result) => {
				published = true;
				return result;
			});
			await Bun.sleep(500);
			// The command holds G S/T S: the publisher (G X) cannot commit underneath it.
			expect(published).toBe(false);
			release();
			const outcome = (await command) as { resolved?: { status: string }; reason?: string };
			expect(await publication).toMatchObject({ status: "activated" });
			// Permitted serializations: the command commits before the publication, or is refused.
			const row = await fx.q(`SELECT 1 FROM "${fx.schema}".document WHERE id = 'racing'`);
			if (outcome.resolved?.status === "applied") expect(row).toHaveLength(1);
			else {
				expect(outcome.reason).toBe("serialization_conflict");
				expect(row).toHaveLength(0);
			}
			// After publication no command can use the stale receipt.
			expect(
				await refusal(
					fx.as("alice").create({
						resource: ref("document", "after"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "after"),
					}),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"move proof: a failed move proof is denied before a recorded conflict or structural refusal",
	async () => {
		const fx = await setup();
		try {
			const before = await fx.snapshot();
			const d1 = await fx.revisionOf("document", "d1");
			// carol passes the ordinary checks but holds a document:read deny: the proof fails.
			// Stale version (recorded conflict) and the current parent (recorded structural refusal)
			// both answer the uniform denial, never revealing version or position.
			for (const [parent, version] of [
				["f2", "stale"],
				["f1", d1?.version ?? ""],
			] as const)
				expect(
					await fx.as("carol").move({
						resource: ref("document", "d1"),
						parent: ref("folder", parent),
						expectedResourceVersion: version,
						expectedSharingRevision: d1?.revision ?? "",
					}),
				).toEqual({ status: "denied" });
			// The same two attempts by alice (proof passes) keep their exact outcomes.
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: "stale",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "conflict" });
			expect(
				await fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f1"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			).toEqual({ status: "refused", refusal: "hierarchy_exists" });
			expect(await fx.snapshot()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"profile binding: a search_path that mis-resolves a Sharing relation refuses every command with no effect",
	async () => {
		const fx = await setup();
		const shadow = `${fx.schema}_shadow`;
		const pool = new Pool({
			connectionString: postgresTestUrl as string,
			max: 2,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${shadow},${fx.schema},pg_catalog`,
		});
		try {
			// A same-named owner table in an EARLIER search_path schema: unqualified Sharing SQL of
			// the document family would land outside the registered family.
			await fx.q(`CREATE SCHEMA "${shadow}"`);
			await fx.q(
				`CREATE TABLE "${shadow}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_owner" (LIKE "${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_owner" INCLUDING ALL)`,
			);
			const executor = createPgExecutor(pool);
			const projection = createPostgresLocalIdentityProjection({
				table: [fx.schema, "identity_projection"],
			});
			const resources = Object.fromEntries(
				TYPES.map((type) => {
					const adapter = createPostgresSharingAdapter({
						executor,
						resource: fx.descriptors[type],
						lockEligibleSubjects: projection.lockEligibleSubjects,
						fencePolicy: createPostgresPolicyFence({ schema: fx.schema }),
					});
					configurePostgresAdapterHierarchyReads(adapter, {
						authorityEpoch: EPOCH,
						configurationGeneration: fx.generation,
						identity: projection.identity,
						fences: projection,
						bootstrap: fx.bootstrapProvider,
					});
					return [type, sharingConfig(type, adapter)];
				}),
			);
			const sharing = await createVersionedSharing({
				definition: defineSharing({ policy, resources: resources as never }),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: createPostgresPolicyStore({ executor, schema: fx.schema }),
			});
			const facade = createPostgresHierarchyCommands({
				sharing,
				policy,
				commands: commandMap as never,
				bootstrap: fx.bootstrapProvider,
				authorityEpoch: EPOCH,
				configurationGeneration: fx.generation,
			} as never).forTenant({ tenantId: TENANT, actor: user("alice") });
			const before = await fx.snapshot();
			const d1 = await fx.revisionOf("document", "d1");
			let called = 0;
			const attempts = [
				() =>
					facade.create({
						resource: ref("document", "dn"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: async () => {
							called += 1;
							return "applied" as const;
						},
					}),
				() =>
					facade.move({
						resource: ref("document", "d1"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
					}),
				() =>
					facade.delete({
						resource: ref("document", "d1"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
						idempotencyKey: "del-shadow",
						idempotencyFingerprint: "fp",
						occurredAt: new Date(),
						deleteResource: async () => {
							called += 1;
							return "applied" as const;
						},
					}),
			];
			for (const attempt of attempts)
				expect(await refusal(attempt())).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "profile_mismatch",
				});
			expect(called).toBe(0);
			expect(await fx.snapshot()).toEqual(before);
			expect(
				(
					await fx.q(
						`SELECT count(*)::int AS n FROM "${shadow}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_owner"`,
					)
				)[0],
			).toEqual({ n: 0 });
		} finally {
			await pool.end();
			await fx.q(`DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"callback postconditions: move/delete callback postconditions abort with H, P and application rows unchanged",
	async () => {
		const fx = await setup();
		try {
			// A member row on d1 exists before the moves (flat test setup via direct SQL is not used:
			// the Sharing state comes from initialization; add the member through the base table).
			await fx.q(
				`INSERT INTO "${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ($1, 'd1', 'user', 'bob', 'viewer', now(), 'user', 'owner')`,
				[TENANT],
			);
			const before = await fx.snapshot();
			const d1 = await fx.revisionOf("document", "d1");
			const memberTable = `"${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_member"`;
			const ownerTable = `"${fx.schema}"."${fx.descriptors.document.sharingTablePrefix}_rolebook_owner"`;
			const move = (moveResource: (tx: SerializablePostgresTransaction) => Promise<"applied">) =>
				fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
					moveResource,
				});
			// A member rewrite and an owner rewrite inside the move callback both abort.
			await expect(
				move(async (tx) => {
					await tx.query(`UPDATE ${memberTable} SET role = 'viewer2' WHERE resource_id = 'd1'`);
					return "applied";
				}),
			).rejects.toThrow("changed the resource's Sharing identity");
			await expect(
				move(async (tx) => {
					await tx.query(
						`UPDATE ${ownerTable} SET created_by_id = 'mallory' WHERE resource_id = 'd1'`,
					);
					return "applied";
				}),
			).rejects.toThrow("changed the resource's Sharing identity");
			await expect(move(async () => "skipped" as never)).rejects.toThrow(
				"did not report an applied update",
			);
			const remove = (
				deleteResource: (tx: SerializablePostgresTransaction) => Promise<"applied">,
			) =>
				fx.as("alice").delete({
					resource: ref("document", "d1"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
					idempotencyKey: "del-b4",
					idempotencyFingerprint: "fp",
					occurredAt: new Date(),
					deleteResource,
				});
			// The application row left in place, and a non-applied answer, both abort.
			await expect(remove(async () => "applied")).rejects.toThrow("left the resource row live");
			await expect(remove(async () => "skipped" as never)).rejects.toThrow(
				"did not report a completed delete",
			);
			expect(await fx.snapshot()).toEqual(before);
			const [member] = await fx.q(`SELECT role FROM ${memberTable} WHERE resource_id = 'd1'`);
			expect(member).toEqual({ role: "viewer" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"enrolled leave requires a direct grant and replays only for an eligible actor",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			const folder = ref("folder", "f1");
			const document = ref("document", "d1");
			await fx.setIdentity("gina", []);
			const grant = await as("alice").execute({
				kind: "grantRole",
				resource: folder,
				subject: user("gina"),
				role: "reader",
				idempotencyKey: "reader",
			});
			if (!grant.ok) throw new Error(grant.code);
			const read = () => as("gina").authorize({ resource: document, action: "read" });
			expect(await read()).toMatchObject({ allowed: true });
			expect(
				await as("gina").execute({
					kind: "leave",
					resource: document,
					idempotencyKey: "inherited",
				}),
			).toMatchObject({ code: "NOT_FOUND_OR_DENIED" });
			const leave = {
				kind: "leave",
				resource: folder,
				idempotencyKey: "leave",
				expectedSharingRevision: grant.sharingRevision,
			} as const;
			const result = await as("gina").execute(leave);
			if (!result.ok) throw new Error(result.code);
			expect(result.code).toBe("APPLIED");
			expect(await read()).toMatchObject({ allowed: false });
			expect(await as("gina").execute(leave)).toEqual({ ...result, code: "ALREADY_APPLIED" });
			await fx.setIdentity("gina", [], { eligible: false });
			expect(await as("gina").execute(leave)).toMatchObject({ code: "NOT_TENANT_MEMBER" });
			const history = await as("bob").auditHistory({ resource: folder, limit: 10 });
			if (!history.ok) throw new Error(history.code);
			expect(history.page.events.filter((event) => event.action === "member.left")).toMatchObject([
				{ actor: user("gina"), subject: user("gina") },
			]);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"enrolled writers: grant/change/revoke/renew, DS counterexamples, transfer refusal, IN-7 revisions",
	async () => {
		const fx = await setup();
		try {
			const members = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			const state = async () => ({
				members: await fx.q(
					`SELECT resource_id, subject_id, role, expires_at FROM ${members} ORDER BY 1, 2`,
				),
				a: await fx.q(
					`SELECT membership_revision::text AS m, receipt_digest FROM ${quote(fx.tables.admission)}`,
				),
				p: await fx.q(
					`SELECT subject_id, generation::text AS g FROM ${quote(fx.tables.principalGeneration)} ORDER BY 1`,
				),
			});
			await fx.setIdentity("gina", []);
			await fx.setIdentity("hank", []);
			const initial = await state();
			const receipt = initial.a[0]?.receipt_digest;
			// 1. alice (space_admin above w1) grants gina viewer on folder f1: applied through the
			// enrolled writer (the generic identity callback THROWS if consulted).
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "g1",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			const afterGrant = await state();
			expect(afterGrant.members).toContainEqual(
				expect.objectContaining({ resource_id: "f1", subject_id: "gina", role: "viewer" }),
			);
			// IN-7: current A membership revision advanced once; the receipt (historical witness) is
			// unchanged and inherited reads stay usable.
			expect(afterGrant.a).toEqual([{ m: "1", receipt_digest: receipt }]);
			expect(afterGrant.p).toEqual(
				expect.arrayContaining([
					{ subject_id: "alice", g: "1" },
					{ subject_id: "gina", g: "1" },
				]),
			);
			expect(
				await fx.sharing
					.forTenant({ tenantId: TENANT, actor: user("gina") })
					.authorize({ resource: ref("folder", "f1"), action: "read" }),
			).toMatchObject({ allowed: true });
			// Replay of the same key: already applied, no second effect.
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "g1",
				}),
			).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
			const reaching = (actor: string, folder: string, key: string) =>
				as(actor).execute({
					kind: "grantRole",
					resource: ref("folder", folder),
					subject: user("hank"),
					role: "reader",
					idempotencyKey: key,
				});
			// 2. DS-2 counterexamples (every refusal rolls back: no member, A or P change).
			const beforeRefusals = await state();
			// Copied deny: carol passes the ordinary checks but holds a document:read deny anywhere.
			expect(await reaching("carol", "f2", "c1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
			// Proxy owner without read: bob OWNS f1 (management passes) but holds no unrestricted
			// document:read at or above f1; ownership never satisfies DS-2.
			expect(await reaching("bob", "f1", "b1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(await state()).toEqual(beforeRefusals);
			// frank holds space_admin (document:*) above f2: allowed.
			expect(await reaching("frank", "f2", "f1")).toMatchObject({ ok: true });
			// 3. Renewal / reinstatement re-hands-out the role: DS applies (carol refused, alice ok).
			const renew = (actor: string, key: string) =>
				as(actor).execute({
					kind: "changeRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "reader",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: key,
				});
			expect(await renew("carol", "r1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(await renew("alice", "r2")).toMatchObject({ ok: true });
			// 4. DS-4: a deny-carrying membership cannot be lifted by a non-owner at an inheriting scope.
			expect(
				await as("alice").execute({
					kind: "changeRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "restricted",
					idempotencyKey: "x1",
				}),
			).toMatchObject({ ok: true });
			expect(
				await as("alice").execute({
					kind: "revokeMember",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					idempotencyKey: "x2",
				}),
			).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
			expect(
				await as("hank").execute({
					kind: "leave",
					resource: ref("folder", "f2"),
					idempotencyKey: "lift-deny",
				}),
			).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
			// f2's owner lifts it as recovery.
			expect(
				await as("owner").execute({
					kind: "revokeMember",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					idempotencyKey: "x3",
				}),
			).toMatchObject({ ok: true });
			// 5. Ownership transfer at an inheriting scope stays refused (74 lane).
			expect(
				await as("owner").execute({
					kind: "transferOwnership",
					resource: ref("folder", "f2"),
					to: user("gina"),
					idempotencyKey: "t1",
				}),
			).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
			// 6. A plain revoke (no deny lifted) by a manager applies; A advanced once per effect.
			expect(
				await as("alice").execute({
					kind: "revokeMember",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					idempotencyKey: "v1",
				}),
			).toMatchObject({ ok: true });
			const final = await state();
			expect(final.a).toEqual([{ m: "6", receipt_digest: receipt }]);
			// 7. Tenant-level unavailability precedes everything (bootstrap removed): the thrown typed
			// `corrupt` escapes execute (C0-1) with no effect.
			await fx.q(`DELETE FROM "${fx.schema}".tenant_admin`);
			const regrant = () =>
				as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "g9",
				});
			await expectHierarchyRefusal(regrant(), "corrupt");
			expect(await state()).toEqual(final);
			// Bootstrap restored: the same enrolled writer applies again (A advances once).
			await fx.q(
				`INSERT INTO "${fx.schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
				[TENANT],
			);
			expect(await regrant()).toMatchObject({ ok: true, code: "APPLIED" });
			expect((await state()).a).toEqual([{ m: "7", receipt_digest: receipt }]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"enrolled invitations: post-fence token privacy, creator recheck, email refusal, tenant outage first",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			const invitations = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_invitation"`;
			await fx.setIdentity("gina", []);
			await fx.setIdentity("hank", []);
			const issue = async (actor: string, subject: string, role: string, key: string) =>
				as(actor).execute({
					kind: "issueInvitation",
					resource: ref("folder", "f2"),
					recipient: { type: "subject", subject: user(subject) },
					role,
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: key,
				} as never);
			const issued = await issue("alice", "gina", "reader", "i1");
			expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
			const token = (issued as { invitation?: { token: string } }).invitation?.token ?? "";
			const accept = (actor: string, value: string, key: string) =>
				as(actor).execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token: value,
					idempotencyKey: key,
				});
			// Privacy-shaped failures, all after the tenant fences, all uniform.
			for (const [value, key] of [
				["not-a-token", "a1"],
				[`${token.split(".")[0]}.wrong-secret`, "a2"],
				["missing-id.secret", "a3"],
			] as const)
				expect(await accept("gina", value, key)).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
			// Wrong recipient keeps its existing code.
			expect(await accept("hank", token, "a4")).toMatchObject({
				ok: false,
				code: "INVITATION_RECIPIENT_MISMATCH",
			});
			// Creator authority is rechecked at acceptance: alice loses her above-folder role.
			const issued2 = await issue("alice", "hank", "reader", "i2");
			const token2 = (issued2 as { invitation?: { token: string } }).invitation?.token ?? "";
			await fx.setIdentity("alice", []);
			expect(await accept("hank", token2, "a5")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			// Tenant-level unavailability outranks every token outcome (floor raised, then restored).
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 2`);
			// C0-1: the thrown typed `protocol_floor` escapes execute before any token outcome.
			for (const value of ["not-a-token", token])
				await expectHierarchyRefusal(accept("gina", value, "a6"), "protocol_floor");
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 1`);
			// A valid acceptance: the creator (restored) still clears DS at acceptance.
			await fx.setIdentity("alice", [...admin]);
			expect(await accept("gina", token, "a7")).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await fx.sharing
					.forTenant({ tenantId: TENANT, actor: user("gina") })
					.authorize({ resource: ref("folder", "f2"), action: "read" }),
			).toMatchObject({ allowed: true });
			// Email recipients have no complete local binding: refused on an enrolled tenant.
			expect(
				await as("alice").execute({
					kind: "issueInvitation",
					resource: ref("folder", "f2"),
					recipient: { type: "email", email: "x@example.com" },
					role: "viewer",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: "i3",
				} as never),
			).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
			// carol (copied deny) cannot issue a reaching invitation.
			expect(await issue("carol", "hank", "reader", "i4")).toMatchObject({
				ok: false,
				code: "FORBIDDEN",
			});
			const rows = await fx.q(
				`SELECT invitation_id, consumed_at IS NOT NULL AS consumed FROM ${invitations} ORDER BY created_at`,
			);
			expect(rows.map((row: { consumed: boolean }) => row.consumed)).toEqual([true, false]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"supplement item 3: a member-only search_path shadow refuses commands and enrolled writers before B",
	async () => {
		const fx = await setup();
		const shadow = `${fx.schema}_mshadow`;
		const pool = new Pool({
			connectionString: postgresTestUrl as string,
			max: 2,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${shadow},${fx.schema},pg_catalog`,
		});
		try {
			const member = `${fx.descriptors.folder.sharingTablePrefix}_rolebook_member`;
			await fx.q(`CREATE SCHEMA "${shadow}"`);
			// ONLY the member table is shadowed; resource and owner resolve correctly.
			await fx.q(
				`CREATE TABLE "${shadow}"."${member}" (LIKE "${fx.schema}"."${member}" INCLUDING ALL)`,
			);
			const executor = createPgExecutor(pool);
			const projection = createPostgresLocalIdentityProjection({
				table: [fx.schema, "identity_projection"],
			});
			const resources = Object.fromEntries(
				TYPES.map((type) => {
					const adapter = createPostgresSharingAdapter({
						executor,
						resource: fx.descriptors[type],
						lockEligibleSubjects: projection.lockEligibleSubjects,
						fencePolicy: createPostgresPolicyFence({ schema: fx.schema }),
					});
					configurePostgresAdapterHierarchyReads(adapter, {
						authorityEpoch: EPOCH,
						configurationGeneration: fx.generation,
						identity: projection.identity,
						fences: projection,
						bootstrap: fx.bootstrapProvider,
					});
					return [type, sharingConfig(type, adapter)];
				}),
			);
			const sharing = await createVersionedSharing({
				definition: defineSharing({ policy, resources: resources as never }),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: createPostgresPolicyStore({ executor, schema: fx.schema }),
			});
			const facade = createPostgresHierarchyCommands({
				sharing,
				policy,
				commands: commandMap as never,
				bootstrap: fx.bootstrapProvider,
				authorityEpoch: EPOCH,
				configurationGeneration: fx.generation,
			} as never).forTenant({ tenantId: TENANT, actor: user("alice") });
			const before = await fx.snapshot();
			expect(
				await refusal(
					facade.create({
						resource: ref("folder", "fz"),
						parent: ref("workspace", "w1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("folder", "fz"),
					}),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			await fx.setIdentity("gina", []);
			const grantGina = (via: typeof sharing, key: string) =>
				via.forTenant({ tenantId: TENANT, actor: user("alice") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: key,
				});
			// C0-1: the thrown typed `profile_mismatch` escapes execute before B, with no effect.
			await expectHierarchyRefusal(grantGina(sharing, "shadow-1"), "profile_mismatch");
			expect(await fx.snapshot()).toEqual(before);
			expect((await fx.q(`SELECT count(*)::int AS n FROM "${shadow}"."${member}"`))[0]).toEqual({
				n: 0,
			});
			// The same writer over the fixture's unshadowed executor applies normally.
			expect(await grantGina(fx.sharing as typeof sharing, "shadow-ok")).toMatchObject({
				ok: true,
				code: "APPLIED",
			});
			expect((await fx.q(`SELECT count(*)::int AS n FROM "${shadow}"."${member}"`))[0]).toEqual({
				n: 0,
			});
		} finally {
			await pool.end();
			await fx.q(`DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"supplement: mismatched or omitted bootstrap providers across adapters refuse construction",
	async () => {
		const fx = await setup();
		try {
			const other = createPostgresBootstrapIntegrity({
				profile: fx.profile,
				policyStore: fx.policyStoreConfig,
				descriptor: {
					resourceType: "tenant_admin",
					schema: fx.schema,
					table: "tenant_admin",
					tenantColumn: "workspace_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
				},
			});
			const build = (providerFor: (type: string) => unknown) => {
				const resources = Object.fromEntries(
					TYPES.map((type) => {
						const adapter = createPostgresSharingAdapter({
							executor: fx.executor,
							resource: fx.descriptors[type],
							lockEligibleSubjects: fx.projection.lockEligibleSubjects,
							fencePolicy: createPostgresPolicyFence({ schema: fx.schema }),
						});
						configurePostgresAdapterHierarchyReads(adapter, {
							authorityEpoch: EPOCH,
							configurationGeneration: fx.generation,
							identity: fx.projection.identity,
							fences: fx.projection,
							bootstrap: providerFor(type),
						} as never);
						return [type, sharingConfig(type, adapter)];
					}),
				);
				return fx.sharingFor(resources as typeof fx.resources);
			};
			// A second, equal-digest but DIFFERENT provider object on one adapter: refused.
			const mixed = await build((type) => (type === "document" ? other : fx.bootstrapProvider));
			expect(() => fx.facadeFor(mixed)).toThrow("must agree");
			// Omitted provider: the read configuration itself refuses.
			expect(() => build(() => undefined)).toThrow("bootstrap provider");
			// A provider of the wrong bootstrap type cannot back the command map.
			const wrongType = createPostgresBootstrapIntegrity({
				profile: fx.profile,
				policyStore: fx.policyStoreConfig,
				descriptor: {
					resourceType: "extra",
					schema: fx.schema,
					table: "tenant_admin",
					tenantColumn: "workspace_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
				},
			});
			expect(() => fx.facadeFor(fx.sharing, { bootstrap: wrongType })).toThrow(
				"first-party bootstrap provider",
			);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"enrolled writer races: concurrent grants and grant vs move serialize; A advances per effect",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			for (const id of ["gina", "hank", "ivan"]) await fx.setIdentity(id, []);
			const revision = async () =>
				(await fx.q(`SELECT membership_revision::text AS m FROM ${quote(fx.tables.admission)}`))[0]
					?.m;
			const grant = (subject: string, folder: string, key: string) =>
				as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", folder),
					subject: user(subject),
					role: "viewer",
					idempotencyKey: key,
				});
			const results = await Promise.all([
				grant("gina", "f1", "race-1"),
				grant("hank", "f1", "race-2"),
				grant("ivan", "f2", "race-3"),
			]);
			for (const result of results) expect(result).toMatchObject({ ok: true });
			expect(await revision()).toBe("3");
			// A grant on f1 racing a move of d1 (under f1) into f2: both commit in some serial order.
			const d1 = await fx.revisionOf("document", "d1");
			const [granted, moved] = await Promise.all([
				as("alice").execute({
					kind: "revokeMember",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					idempotencyKey: "race-4",
				}),
				fx.as("alice").move({
					resource: ref("document", "d1"),
					parent: ref("folder", "f2"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
				}),
			]);
			expect(granted).toMatchObject({ ok: true });
			expect(moved).toMatchObject({ status: "applied" });
			expect(await revision()).toBe("4");
			const [link] = await fx.q(
				`SELECT parent_id FROM ${quote(fx.tables.link)} WHERE resource_id = 'd1'`,
			);
			expect(link).toMatchObject({ parent_id: "f2" });
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"EW2: stored email acceptance waits for actor/creator E/I, then ordinary or uniform outcomes, no effects",
	async () => {
		const fx = await setup();
		try {
			const tokens = createHmacInvitationTokens(invitationKey);
			const secret = "stored-email-secret-0123456789";
			const invitations = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_invitation"`;
			// TEST SETUP (C1 direct SQL): a stored email invitation created by alice on f2.
			await fx.q(
				`INSERT INTO ${invitations} (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ($1, 'f2', 'mail1', 'x@example.com', 'viewer', $2, now() + interval '1 hour', now(), 'user', 'alice')`,
				[TENANT, tokens.digest(secret)],
			);
			await fx.setIdentity("gina", []);
			const state = async () => ({
				invitation: await fx.q(
					`SELECT consumed_at FROM ${invitations} WHERE invitation_id = 'mail1'`,
				),
				a: await fx.q(`SELECT membership_revision::text AS m FROM ${quote(fx.tables.admission)}`),
				p: await fx.q(`SELECT * FROM ${quote(fx.tables.principalGeneration)} ORDER BY 1, 2, 3`),
			});
			const before = await state();
			const accept = (actor: string, token: string, key: string) =>
				fx.sharing.forTenant({ tenantId: TENANT, actor: user(actor) }).execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token,
					idempotencyKey: key,
				});
			// Eligible actor: valid and bad tokens are the same uniform outcome.
			for (const [token, key] of [
				[`mail1.${secret}`, "e1"],
				["mail1.wrong", "e2"],
			] as const)
				expect(await accept("gina", token, key)).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
			// Known-valid ineligible actor: the ordinary NOT_TENANT_MEMBER (not a backend outage).
			expect(await accept("erin", `mail1.${secret}`, "e3")).toMatchObject({
				ok: false,
				code: "NOT_TENANT_MEMBER",
			});
			// Malformed actor projection: typed identity unavailability.
			await fx.q(
				`INSERT INTO "${fx.schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes)
VALUES ($1, 'user', 'mallory', true, 1, '[]'::jsonb, '{"x":1}'::jsonb, '{}'::jsonb)`,
				[TENANT],
			);
			// C0-1: the thrown typed `identity_unavailable` escapes execute (no effect, checked below).
			await expectHierarchyRefusal(
				accept("mallory", `mail1.${secret}`, "e4"),
				"identity_unavailable",
			);
			// Eligible actor, known-ineligible creator: still the uniform outcome.
			await fx.setIdentity("alice", admin, { eligible: false });
			expect(await accept("gina", `mail1.${secret}`, "e5")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			expect(await state()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"enrolled writer group closure: a group-held deny forbids DS; group keys join P; groups fenced",
	async () => {
		const fx = await setup();
		try {
			const projection = `"${fx.schema}".identity_projection`;
			const withGroups = async (id: string, team: string) => {
				await fx.setIdentity(id, admin);
				await fx.q(
					`UPDATE ${projection} SET groups = $3::text::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND id = $2`,
					[TENANT, id, JSON.stringify([{ type: "team", id: team }])],
				);
			};
			await withGroups("gwen", "t-deny");
			await withGroups("gus", "t-ok");
			await fx.setIdentity("hank", []);
			// TEST SETUP (C1 direct SQL): the deny-carrying team membership on f1.
			await fx.q(
				`INSERT INTO "${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'f1', 'team', 't-deny', 'restricted', now(), 'user', 'owner')`,
				[TENANT],
			);
			const grant = (actor: string, key: string) =>
				fx.sharing.forTenant({ tenantId: TENANT, actor: user(actor) }).execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "reader",
					idempotencyKey: key,
				});
			// DS-2 step 3 sees the actor's GROUP principal's deny anywhere in the tenant.
			expect(await grant("gwen", "gw1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(await grant("gus", "gu1")).toMatchObject({ ok: true });
			const p = await fx.q(
				`SELECT subject_type, subject_id, generation::text AS g FROM ${quote(fx.tables.principalGeneration)} ORDER BY 1, 2`,
			);
			// The complete affected closure: actor, its group, the subject.
			expect(p).toEqual(
				expect.arrayContaining([
					{ subject_type: "team", subject_id: "t-ok", g: "1" },
					{ subject_type: "user", subject_id: "gus", g: "1" },
					{ subject_type: "user", subject_id: "hank", g: "1" },
				]),
			);
			expect(p.some((row: { subject_id: string }) => row.subject_id === "t-deny")).toBe(false);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

/**
 * Records EVERY statement the fixture pool's real pg clients send to the server (not helper calls).
 * `onStatement` may run concurrent work from ANOTHER connection at an exact point of the writer.
 */
function tracePool(pool: Pool) {
	/** `client`: the issuing pg connection (stable per physical client). */
	const statements: { text: string; values: unknown[]; client: number }[] = [];
	let onStatement:
		| ((text: string, values: unknown[], client: number) => Promise<void> | void)
		| undefined;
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
					await onStatement?.(text, Array.isArray(values) ? values : [], id);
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
 * Lock-acquiring statements only (FOR SHARE/UPDATE row locks and INSERT/UPDATE/DELETE row writes),
 * ranked by the relation they lock: B=1 A=2 H=3 R=4 G/T=5 E/I=6 P=7 effects=8 J=9. Plain reads
 * (catalog proofs, projection reads, inherited state reads, DS scans) take no row lock and are
 * excluded. Unknown lock statements fail the test.
 */
function lockRanks(statements: readonly { text: string; values: unknown[] }[]) {
	const ranks: { rank: number; key: string }[] = [];
	for (const { text, values } of statements) {
		const sql = text.toLowerCase();
		const locks = /\bfor (share|update)\b/.test(sql) || /^\s*(insert|update|delete)\b/.test(sql);
		if (!locks) continue;
		const key = JSON.stringify([text, values]);
		const rank = sql.includes("_tenant_writer_barrier")
			? 1
			: sql.includes("_hierarchy_admission") &&
				  sql.includes("membership_revision = membership_revision + 1")
				? 8
				: sql.includes("_hierarchy_admission")
					? 2
					: sql.includes("_hierarchy_tenant")
						? 3
						: sql.includes("_principal_generation")
							? 7
							: sql.includes("identity_projection")
								? 6
								: /rolebook_policy_|rolebook_tenant_role|_descriptor_profile|_policy_issuer/.test(
											sql,
									  )
									? 5
									: sql.includes("_rolebook_idempotency") || sql.includes("_rolebook_audit")
										? 9
										: /^\s*(insert|update|delete)/.test(sql) &&
											  /_rolebook_(member|owner|invitation)|"(folder|document|workspace)"/.test(
													sql,
											  )
											? 8
											: // Effect-handler row locks (e.g. transfer's owner FOR UPDATE).
												/_rolebook_(member|owner)/.test(sql)
												? 8
												: /tenant_admin|_rolebook_invitation|"(folder|document|workspace)"/.test(
															sql,
													  )
													? 4
													: 0;
		if (rank === 0) throw new Error(`unclassified lock statement: ${text}`);
		ranks.push({ rank, key });
	}
	return ranks;
}

/** No lock of an earlier rank after a later one, except re-asserting an identical held lock. */
function expectCanonicalOrder(ranks: readonly { rank: number; key: string }[]) {
	let highest = 0;
	const held = new Set<string>();
	for (const { rank, key } of ranks) {
		if (rank < highest && !held.has(key)) throw new Error(`rank ${rank} after ${highest}: ${key}`);
		highest = Math.max(highest, rank);
		held.add(key);
	}
}

postgresTest(
	"an enrolled registered family with no facade adapter context: a public create is profile_unbound before its callback or any effect",
	async () => {
		const fx = await setup({ enrollExtra: true });
		try {
			const extraTables = ["member", "audit", "lifecycle"].map(
				(suffix) =>
					`"${fx.schema}"."${fx.descriptors.extra.sharingTablePrefix}_rolebook_${suffix}"`,
			);
			const state = async () => ({
				control: await c03Control(fx),
				extra: await Promise.all(
					extraTables.map((table) => fx.q(`SELECT * FROM ${table} ORDER BY 1, 2`)),
				),
			});
			// Healthy control on this same fixture: the full definition's configured family applies.
			expect(
				await fx.as("alice").create({
					resource: ref("document", "ok-extra"),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "ok-extra"),
				}),
			).toMatchObject({ status: "applied" });
			// The partial definition omits only `extra`; every configured command type is still bound,
			// so construction succeeds with the unchanged command map and generation.
			const partial = await fx.sharingFor(
				Object.fromEntries(
					Object.entries(fx.resources).filter(([type]) => type !== "extra"),
				) as typeof fx.resources,
			);
			const omitted = fx.facadeFor(partial);
			const before = await state();
			let called = false;
			const refused = await omitted
				.forTenant({ tenantId: TENANT, actor: user("alice") })
				.create({
					resource: ref("extra", "unbound-extra"),
					parent: null,
					occurredAt: new Date(),
					createResource: async () => {
						called = true;
						return "applied" as const;
					},
				})
				.catch((error) => error);
			expect(refused).toBeInstanceOf(HierarchyUnavailableError);
			expect(refused).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" });
			expect(called).toBe(false);
			expect(await state()).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"facade command with several principals: generation rows lock in canonical [type,id] order, before any effect",
	async () => {
		const fx = await setup();
		try {
			// The actor's principals arrive as [actor, ...groups] = user:pia, team:t-z, team:t-a; the
			// canonical JSON-pair order is team:t-a < team:t-z < user:pia, so input order would differ.
			await fx.setIdentity("pia", admin);
			await fx.q(
				`UPDATE "${fx.schema}".identity_projection SET groups = $3::text::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND id = $2`,
				[
					TENANT,
					"pia",
					JSON.stringify([
						{ type: "team", id: "t-z" },
						{ type: "team", id: "t-a" },
					]),
				],
			);
			const trace = tracePool(fx.pool);
			expect(
				await fx.as("pia").create({
					resource: ref("document", "dp"),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "dp"),
				}),
			).toMatchObject({ status: "applied" });
			// The per-principal lock statements (a set-based generation read earlier is not a lock).
			const table = quoteIdentifier(fx.tables.principalGeneration);
			const generation = trace.statements.flatMap((statement, index) =>
				statement.text.startsWith(`INSERT INTO ${table} (tenant_id, subject_type, subject_id)`) ||
				statement.text.startsWith(`SELECT generation FROM ${table} WHERE`)
					? [{ index, text: statement.text, principal: statement.values.slice(1, 3) }]
					: [],
			);
			// Each principal: its generation row is created if absent, then share-locked, in order.
			expect(generation.map((statement) => statement.principal)).toEqual([
				["team", "t-a"],
				["team", "t-a"],
				["team", "t-z"],
				["team", "t-z"],
				["user", "pia"],
				["user", "pia"],
			]);
			expect(generation.map((statement) => /^\s*INSERT/.test(statement.text))).toEqual([
				true,
				false,
				true,
				false,
				true,
				false,
			]);
			expect(
				generation.every((statement, i) => i % 2 === 0 || /FOR SHARE/.test(statement.text)),
			).toBe(true);
			// No command effect (the hierarchy link, the document row, its owner) precedes the last
			// generation lock.
			const lastLock = Math.max(...generation.map((statement) => statement.index));
			const effects = trace.statements.flatMap((statement, index) =>
				/^\s*insert/i.test(statement.text) &&
				/_hierarchy_link"|"document"|_rolebook_owner"/.test(statement.text)
					? [index]
					: [],
			);
			expect(effects.length).toBeGreaterThanOrEqual(2);
			expect(Math.min(...effects)).toBeGreaterThan(lastLock);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"lock trace (real SQL): grant B,A,H,R,G/T,E/I,P,effects,J; failed acceptance stops before P",
	async () => {
		const fx = await setup();
		try {
			await fx.setIdentity("gina", []);
			const trace = tracePool(fx.pool);
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "trace-g",
				}),
			).toMatchObject({ ok: true });
			const grant = lockRanks(trace.statements);
			expectCanonicalOrder(grant);
			const firsts = [...new Set(grant.map((item) => item.rank))];
			expect(firsts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].filter((rank) => firsts.includes(rank)));
			for (const rank of [1, 2, 3, 4, 5, 6, 7, 8, 9]) expect(firsts).toContain(rank);
			trace.statements.length = 0;
			expect(
				await as("gina").execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token: "nope.secret",
					idempotencyKey: "trace-a",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			const accept = lockRanks(trace.statements);
			expectCanonicalOrder(accept);
			const ranks = new Set(accept.map((item) => item.rank));
			for (const rank of [1, 2, 3, 4, 5, 6]) expect(ranks.has(rank)).toBe(true);
			for (const rank of [7, 8, 9]) expect(ranks.has(rank)).toBe(false);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"identity races: a projection/group-fact change between read and E/I fence never yields a stale effect",
	async () => {
		const fx = await setup();
		try {
			await fx.setIdentity("hank", []);
			const projection = `"${fx.schema}".identity_projection`;
			const sql = new Bun.SQL({ url: postgresTestUrl as string, max: 1 });
			const trace = tracePool(fx.pool);
			const raceOn = (actor: string, change: string) => {
				let fired = false;
				trace.hook = async (text, values) => {
					if (fired || /for share/i.test(text) || !text.includes("identity_projection")) return;
					if (!values.includes(actor)) return;
					fired = true;
					// Committed on ANOTHER connection after the writer's unlocked projection read.
					await sql.unsafe(change, [TENANT, actor]);
				};
			};
			const members = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			const grant = (actor: string, key: string) =>
				fx.sharing.forTenant({ tenantId: TENANT, actor: user(actor) }).execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "reader",
					idempotencyKey: key,
				});
			// 1. The actor becomes ineligible mid-decision: refused (refreshed or fenced), no effect.
			raceOn(
				"alice",
				`UPDATE ${projection} SET eligible = false, revision = revision + 1 WHERE tenant_id = $1 AND id = $2`,
			);
			const first = await grant("alice", "race-id");
			expect(first.ok).toBe(false);
			expect(await fx.q(`SELECT * FROM ${members} WHERE subject_id = 'hank'`)).toEqual([]);
			// 2. Group-fact race: frank joins a team holding a deny-carrying membership; the decision is
			// refreshed (FORBIDDEN or typed refusal), never applied with the stale group set.
			await fx.q(
				`INSERT INTO ${members} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'f1', 'team', 't-deny', 'restricted', now(), 'user', 'owner')`,
				[TENANT],
			);
			raceOn(
				"frank",
				`UPDATE ${projection} SET groups = '[{"type":"team","id":"t-deny"}]'::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND id = $2`,
			);
			const second = await grant("frank", "race-group");
			expect(second.ok).toBe(false);
			expect(await fx.q(`SELECT * FROM ${members} WHERE subject_id = 'hank'`)).toEqual([]);
			trace.hook = undefined;
			await sql.close();
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"policy publication race: writer-first holds G/T until commit; publisher-first ⇒ current-tuple refusal",
	async () => {
		const fx = await setup();
		try {
			await fx.setIdentity("gina", []);
			await fx.setIdentity("hank", []);
			const trace = tracePool(fx.pool);
			const next = (version: string) =>
				definePolicy({
					...policy,
					version,
					roles: {
						...policy.roles,
						[`auditor_${version}`]: {
							scope: "folder",
							rules: [{ effect: "allow", permission: "folder:read" }],
						},
					},
				} as never);
			let publication: Promise<unknown> | undefined;
			let publisherStart = -1;
			let writerClient = -1;
			trace.hook = (text, _values, client) => {
				// Writer-first: after the writer's G/T row locks and at its first E/I fence statement.
				if (publication || !/identity_projection/i.test(text) || !/for share/i.test(text)) return;
				publisherStart = trace.statements.length;
				writerClient = client;
				publication = publish(fx.store, next("2"));
			};
			expect(
				await fx.sharing.forTenant({ tenantId: TENANT, actor: user("alice") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "pub-1",
				}),
			).toMatchObject({ ok: true });
			const writerDone = trace.statements.length;
			trace.hook = undefined;
			expect(publication).toBeDefined();
			expect(await publication).toMatchObject({ status: "activated" });
			// The publisher never took a B/A/H/R lock: EVERY statement the publisher's own connections
			// sent (any connection but the writer's while the writer ran; any connection afterwards),
			// unfiltered, is ranked — and every lock among them is policy-rank (G/T = 5).
			const publisherStatements = trace.statements
				.slice(publisherStart)
				.filter(
					(statement, index) =>
						statement.client !== writerClient || publisherStart + index >= writerDone,
				);
			const publisherRanks = lockRanks(publisherStatements);
			expect(publisherRanks.length).toBeGreaterThan(0);
			expect(publisherRanks.map((item) => item.rank)).toEqual(publisherRanks.map(() => 5));
			for (const statement of publisherStatements)
				expect(statement.text).not.toMatch(
					/_tenant_writer_barrier|_hierarchy_admission|_hierarchy_tenant|tenant_admin/i,
				);
			// Publisher-first: the receipt's policy tuple is no longer current ⇒ tenant-level refusal,
			// thrown typed `policy_incompatible` (C0-1), with no effect.
			const beforeStale = await fx.snapshot();
			await expectHierarchyRefusal(
				fx.sharing.forTenant({ tenantId: TENANT, actor: user("alice") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("hank"),
					role: "viewer",
					idempotencyKey: "pub-2",
				}),
				"policy_incompatible",
			);
			expect(await fx.snapshot()).toEqual(beforeStale);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"unknown stored role in actor evidence ⇒ DELEGATION_UNAVAILABLE, no effect; >69-key legitimate closure applies",
	async () => {
		const fx = await setup();
		try {
			await fx.setIdentity("hank", []);
			const members = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			// TEST SETUP (C1 direct SQL): an unknown label on frank's row elsewhere in the tenant.
			await fx.q(
				`INSERT INTO ${members} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'f3', 'user', 'frank', 'mystery', now(), 'user', 'owner')`,
				[TENANT],
			);
			const before = await fx.snapshot();
			expect(
				await fx.sharing.forTenant({ tenantId: TENANT, actor: user("frank") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "reader",
					idempotencyKey: "unknown-1",
				}),
			).toMatchObject({ ok: false, code: "DELEGATION_UNAVAILABLE" });
			expect(await fx.snapshot()).toEqual(before);
			// A legitimate closure larger than the old 69 guess: actor and subject each with 64 groups
			// (the per-principal maximum) ⇒ 130 projection keys, all fenced and advanced in P.
			const projection = `"${fx.schema}".identity_projection`;
			const groups = (prefix: string) =>
				JSON.stringify(
					Array.from({ length: 64 }, (_, index) => ({ type: "team", id: `${prefix}${index}` })),
				);
			await fx.setIdentity("big", admin);
			await fx.setIdentity("wide", []);
			for (const [id, prefix] of [
				["big", "a"],
				["wide", "b"],
			] as const)
				await fx.q(
					`UPDATE ${projection} SET groups = $3::text::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND id = $2`,
					[TENANT, id, groups(prefix)],
				);
			expect(
				await fx.sharing.forTenant({ tenantId: TENANT, actor: user("big") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("wide"),
					role: "viewer",
					idempotencyKey: "wide-1",
				}),
			).toMatchObject({ ok: true });
			const advanced = await fx.q(
				`SELECT count(*)::int AS n FROM ${quote(fx.tables.principalGeneration)} WHERE generation > 0`,
			);
			expect(advanced[0]).toEqual({ n: 130 });
			// 65 groups exceeds the per-principal validator: typed identity unavailability.
			await fx.q(
				`UPDATE ${projection} SET groups = $3::text::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND id = $2`,
				[
					TENANT,
					"big",
					JSON.stringify(
						Array.from({ length: 65 }, (_, index) => ({ type: "team", id: `c${index}` })),
					),
				],
			);
			// C0-1: thrown typed `identity_unavailable` (captureLocalIdentity), with no effect.
			const beforeOversized = await fx.snapshot();
			await expectHierarchyRefusal(
				fx.sharing.forTenant({ tenantId: TENANT, actor: user("big") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "viewer",
					idempotencyKey: "wide-2",
				}),
				"identity_unavailable",
			);
			expect(await fx.snapshot()).toEqual(beforeOversized);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"EW4: fresh self-transfer at a non-inheriting enrolled scope is J-only + sealed; real transfer unchanged",
	async () => {
		const fx = await setup();
		try {
			const prefix = fx.descriptors.document.sharingTablePrefix;
			const state = async () => ({
				p: await fx.q(`SELECT * FROM ${quote(fx.tables.principalGeneration)} ORDER BY 1, 2, 3`),
				a: await fx.q(`SELECT membership_revision::text AS m FROM ${quote(fx.tables.admission)}`),
				owner: await fx.q(
					`SELECT subject_id, incarnation_id FROM "${fx.schema}"."${prefix}_rolebook_owner"`,
				),
				audit: await fx.q(
					`SELECT count(*)::int AS n FROM "${fx.schema}"."${prefix}_rolebook_audit"`,
				),
				// R3: the document family's member rows (non-empty below), compared in full.
				members: await fx.q(
					`SELECT resource_id, subject_type, subject_id, role, expires_at, created_at FROM "${fx.schema}"."${prefix}_rolebook_member" ORDER BY 1, 2, 3`,
				),
			});
			// TEST SETUP (C1 direct SQL): a real live member row on d1, so "members untouched" is
			// evidence, not an empty list.
			await fx.q(
				`INSERT INTO "${fx.schema}"."${prefix}_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ($1, 'd1', 'user', 'hank', 'viewer', now(), 'user', 'owner')`,
				[TENANT],
			);
			const keys = async () =>
				(
					await fx.q(
						`SELECT idempotency_key FROM "${fx.schema}"."${prefix}_rolebook_idempotency" ORDER BY 1`,
					)
				).map((row: { idempotency_key: string }) => row.idempotency_key);
			const transfer = (to: string, key: string) =>
				fx.sharing.forTenant({ tenantId: TENANT, actor: user("owner") }).execute({
					kind: "transferOwnership",
					resource: ref("document", "d1"),
					to: user(to),
					idempotencyKey: key,
				});
			const before = await state();
			expect(before.members).toEqual([
				expect.objectContaining({ resource_id: "d1", subject_id: "hank", role: "viewer" }),
			]);
			expect(await transfer("owner", "self-1")).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(await state()).toEqual(before);
			expect(await keys()).toContain("self-1");
			// Same-key retry: read-only replay, nothing changes.
			const recorded = await keys();
			expect(await transfer("owner", "self-1")).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(await keys()).toEqual(recorded);
			expect(await state()).toEqual(before);
			// The mutation-transaction port: a hooked no-op runs enter, then beforeCommit with the
			// revision, inside the same transaction; a throwing beforeCommit rolls the J row back.
			const port = mutationTransactionPort(
				fx.sharing.forTenant({ tenantId: TENANT, actor: user("owner") }),
			);
			if (!port) throw new Error("the tenant must expose a mutation-transaction port");
			expect(port.adapter("document")).toBeDefined();
			expect(port.adapter("missing")).toBeUndefined();
			const calls: string[] = [];
			const hooked = (key: string, fail = false) =>
				port.execute(
					{
						kind: "transferOwnership",
						resource: ref("document", "d1"),
						to: user("owner"),
						idempotencyKey: key,
					},
					{
						deadline: { remainingMs: () => 20_000 },
						enter: async () => {
							calls.push("enter");
						},
						beforeCommit: async (_tx, revision) => {
							calls.push(`beforeCommit ${revision}`);
							if (fail) throw new Error("injected beforeCommit fault");
						},
					},
				);
			const hookedResult = await hooked("self-hooked");
			expect(hookedResult).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
			expect(calls).toEqual([
				"enter",
				`beforeCommit ${(hookedResult as { sharingRevision: string }).sharingRevision}`,
			]);
			expect(await keys()).toContain("self-hooked");
			// A replay answers from the key and runs no completion hook.
			calls.length = 0;
			expect(await hooked("self-hooked")).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
			expect(calls).not.toContain(expect.stringMatching(/^beforeCommit/));
			calls.length = 0;
			await expect(hooked("self-hooked-fault", true)).rejects.toThrow(
				"injected beforeCommit fault",
			);
			expect(calls[0]).toBe("enter");
			expect(await keys()).not.toContain("self-hooked-fault");
			expect(await state()).toEqual(before);
			// Seal: the owner's identity expires between the J write and the seal ⇒ whole rollback.
			await fx.setIdentity("owner", [], { expiresAt: new Date(Date.now() + 1_500).toISOString() });
			const trace = tracePool(fx.pool);
			trace.hook = async (text) => {
				if (/insert into/i.test(text) && text.includes("_rolebook_idempotency"))
					await Bun.sleep(1_700);
			};
			await expect(transfer("owner", "self-2")).rejects.toThrow();
			trace.hook = undefined;
			expect(await keys()).not.toContain("self-2");
			await fx.setIdentity("owner", []);
			// A real transfer still advances P and A and writes its effects.
			await fx.setIdentity("gina", []);
			expect(await transfer("gina", "real-1")).toMatchObject({ ok: true, code: "APPLIED" });
			const after = await state();
			expect(after.a).toEqual([{ m: "1" }]);
			expect(after.owner).toEqual([expect.objectContaining({ subject_id: "gina" })]);
			expect(after.p.length).toBeGreaterThan(before.p.length);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

/** Writer-visible durable evidence of the folder family + A/P (every refusal leaves it unchanged). */
async function writerEvidence(fx: Awaited<ReturnType<typeof setup>>, tenantId = TENANT) {
	const prefix = fx.descriptors.folder.sharingTablePrefix;
	return {
		members: await fx.q(
			`SELECT resource_id, subject_type, subject_id, role FROM "${fx.schema}"."${prefix}_rolebook_member" WHERE tenant_id = $1 ORDER BY 1, 2, 3`,
			[tenantId],
		),
		invitations: await fx.q(
			`SELECT invitation_id, consumed_at IS NOT NULL AS consumed, revoked_at IS NOT NULL AS revoked FROM "${fx.schema}"."${prefix}_rolebook_invitation" WHERE tenant_id = $1 ORDER BY 1`,
			[tenantId],
		),
		j: await fx.q(
			`SELECT idempotency_key FROM "${fx.schema}"."${prefix}_rolebook_idempotency" WHERE tenant_id = $1 ORDER BY 1`,
			[tenantId],
		),
		a: await fx.q(
			`SELECT membership_revision::text AS m FROM ${quote(fx.tables.admission)} WHERE tenant_id = $1`,
			[tenantId],
		),
		p: await fx.q(
			`SELECT subject_type, subject_id, generation::text AS g FROM ${quote(fx.tables.principalGeneration)} WHERE tenant_id = $1 ORDER BY 1, 2`,
			[tenantId],
		),
	};
}

/** TEST SETUP (C1 direct SQL): a stored subject-recipient invitation on f2; returns its token. */
async function storedInvitation(
	fx: Awaited<ReturnType<typeof setup>>,
	input: {
		readonly id: string;
		readonly recipient: { readonly type: string; readonly id: string };
		readonly role: string;
		readonly createdBy: string;
	},
) {
	const secret = `stored-secret-${input.id}-0123456789abcdef`;
	await fx.q(
		`INSERT INTO "${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_invitation" (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ($1, 'f2', $2, $3, $4, $5, $6, now() + interval '1 hour', now(), 'user', $7)`,
		[
			TENANT,
			input.id,
			input.recipient.type,
			input.recipient.id,
			input.role,
			createHmacInvitationTokens(invitationKey).digest(secret),
			input.createdBy,
		],
	);
	return `${input.id}.${secret}`;
}

/** TEST SETUP: a group principal's own projection row, and a user's group facts. */
async function teamProjection(
	fx: Awaited<ReturnType<typeof setup>>,
	id: string,
	row: { eligible?: boolean; expiresAt?: string | null; groups?: string } = {},
) {
	await fx.q(
		`INSERT INTO "${fx.schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'team', $2, $3, 1, '[]'::jsonb, $4::text::jsonb, '{}'::jsonb, $5::timestamptz)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET eligible = EXCLUDED.eligible,
  revision = "${fx.schema}".identity_projection.revision + 1, groups = EXCLUDED.groups,
  expires_at = EXCLUDED.expires_at`,
		[TENANT, id, row.eligible ?? true, row.groups ?? "[]", row.expiresAt ?? null],
	);
}
async function userGroups(fx: Awaited<ReturnType<typeof setup>>, id: string, teams: string[]) {
	await fx.q(
		`UPDATE "${fx.schema}".identity_projection SET groups = $3::text::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND subject_type = 'user' AND id = $2`,
		[TENANT, id, JSON.stringify(teams.map((team) => ({ type: "team", id: team })))],
	);
}

postgresTest(
	"R2: owner changeRole of a group in its own closure is SELF_PROMOTION with byte-identical evidence",
	async () => {
		const fx = await setup();
		try {
			await teamProjection(fx, "t-b1");
			await userGroups(fx, "owner", ["t-b1"]);
			// TEST SETUP (C1 direct SQL): t-b1 already holds a live reader row on f2, so changeRole
			// targets an existing member (the post-state REPLACES that row).
			await fx.q(
				`INSERT INTO "${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'f2', 'team', 't-b1', 'reader', now(), 'user', 'owner')`,
				[TENANT],
			);
			const before = await writerEvidence(fx);
			expect(
				await fx.sharing.forTenant({ tenantId: TENANT, actor: user("owner") }).execute({
					kind: "changeRole",
					resource: ref("folder", "f2"),
					subject: { type: "team", id: "t-b1" },
					role: "viewer",
					idempotencyKey: "r2-change",
				}),
			).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
			expect(await writerEvidence(fx)).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"B1/T2: DS-2 step 2 on PRE-state only; creator keeps ordinary authority; planned post-state deny blocks",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			for (const team of ["t-b1", "t-d"]) await teamProjection(fx, team);
			for (const id of ["gina", "gwen", "hank", "ivan"]) await fx.setIdentity(id, []);
			await userGroups(fx, "gina", ["t-b1"]);
			await userGroups(fx, "gwen", ["t-d"]);
			// Creator stored on f2 BEFORE `owner` joined the recipient teams. `owner` OWNS f2: the
			// ordinary management check and ceiling pass (owner), but it holds NO unrestricted
			// document:* allow at or above f2 — only DS-2 can refuse.
			const b1 = await storedInvitation(fx, {
				id: "b1",
				recipient: { type: "team", id: "t-b1" },
				role: "reader",
				createdBy: "owner",
			});
			const t2 = await storedInvitation(fx, {
				id: "t2",
				recipient: user("hank"),
				role: "reader",
				createdBy: "owner",
			});
			const c1 = await storedInvitation(fx, {
				id: "c1",
				recipient: user("ivan"),
				role: "reader",
				createdBy: "alice",
			});
			const d1 = await storedInvitation(fx, {
				id: "d1",
				recipient: { type: "team", id: "t-d" },
				role: "mixed",
				createdBy: "owner",
			});
			await userGroups(fx, "owner", ["t-b1", "t-d"]);
			const accept = (actor: string, token: string, key: string) =>
				as(actor).execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token,
					idempotencyKey: key,
				});
			const before = await writerEvidence(fx);
			// T2: owner-created, recipient not an owner principal ⇒ pre-state DS-2 step 2 refuses.
			expect(await accept("hank", t2, "k-t2")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			// B1: the accepted row would land on t-b1, one of the CREATOR's principals; that planned row
			// must not supply its own reaching allow (before the fix this applied).
			expect(await accept("gina", b1, "k-b1")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			expect(await writerEvidence(fx)).toEqual(before);
			// (a) Self-promotion through a group is unchanged (grant and issue).
			expect(
				await as("owner").execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: { type: "team", id: "t-b1" },
					role: "viewer",
					idempotencyKey: "sp-1",
				}),
			).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
			expect(
				await as("owner").execute({
					kind: "issueInvitation",
					resource: ref("folder", "f2"),
					recipient: { type: "subject", subject: { type: "team", id: "t-d" } },
					role: "viewer",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: "sp-2",
				} as never),
			).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
			expect(await writerEvidence(fx)).toEqual(before);
			// (c) A creator with a genuine pre-state reaching allow (alice: space_admin above f2).
			expect(await accept("ivan", c1, "k-c1")).toMatchObject({ ok: true, code: "APPLIED" });
			// The owner gains a genuine above-f2 allow: the SAME refused acceptances now apply, so the
			// only difference was the reaching allow (the tests above reached DS-2).
			await fx.setIdentity("owner", admin);
			expect(await accept("hank", t2, "k-t2b")).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await accept("gina", b1, "k-b1b")).toMatchObject({ ok: true, code: "APPLIED" });
			// (d) Post-state: t-d's planned `mixed` row denies document:delete, a reaching permission
			// (step 3 on the POST state), although the creator's pre-state is clean.
			const settled = await writerEvidence(fx);
			expect(await accept("gwen", d1, "k-d1")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			expect(await writerEvidence(fx)).toEqual(settled);
			// (e) LIVE recipient row: t-e already holds a LIVE deny-carrying `restricted` row on f2 and
			// the creator (owner, genuine pre-state allow) is in t-e. Acceptance leaves that live row
			// unchanged (the SQL handler never rewrites it), so the post state keeps the deny and DS-2
			// step 3 refuses. Replacing it with the invited `reader` row would wrongly apply.
			// (f) EXPIRED recipient row: t-x's expired `restricted` row is replaced by the accepted row.
			const members = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			for (const [team, expires] of [
				["t-e", null],
				["t-x", new Date(Date.now() - 3_600_000).toISOString()],
			] as const) {
				await teamProjection(fx, team);
				await fx.q(
					`INSERT INTO ${members} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, 'f2', 'team', $2, 'restricted', now() - interval '2 hours', 'user', 'owner', $3::timestamptz)`,
					[TENANT, team, expires],
				);
			}
			await fx.setIdentity("gail", []);
			await userGroups(fx, "gail", ["t-e", "t-x"]);
			await userGroups(fx, "owner", ["t-b1", "t-d", "t-e", "t-x"]);
			const e1 = await storedInvitation(fx, {
				id: "e1",
				recipient: { type: "team", id: "t-e" },
				role: "reader",
				createdBy: "owner",
			});
			const x1 = await storedInvitation(fx, {
				id: "x1",
				recipient: { type: "team", id: "t-x" },
				role: "reader",
				createdBy: "owner",
			});
			const live = await writerEvidence(fx);
			expect(await accept("gail", e1, "k-e1")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			expect(await writerEvidence(fx)).toEqual(live);
			// The live deny row removed (owner recovery outside the writer under test): t-x's expired row
			// is then the only one, and acceptance replaces it with the accepted reader row.
			await fx.q(`DELETE FROM ${members} WHERE tenant_id = $1 AND subject_id = 't-e'`, [TENANT]);
			expect(await accept("gail", x1, "k-x1")).toMatchObject({ ok: true, code: "APPLIED" });
			expect((await writerEvidence(fx)).members).toContainEqual({
				resource_id: "f2",
				subject_type: "team",
				subject_id: "t-x",
				role: "reader",
			});
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"B4: acceptance on behalf of a known-ineligible/expired team refuses; malformed is typed; eligible applies",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			await teamProjection(fx, "t-b4");
			await fx.setIdentity("gina", []);
			await userGroups(fx, "gina", ["t-b4"]);
			const issued = await as("alice").execute({
				kind: "issueInvitation",
				resource: ref("folder", "f2"),
				recipient: { type: "subject", subject: { type: "team", id: "t-b4" } },
				role: "reader",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "i-b4",
			} as never);
			expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
			const token = (issued as { invitation?: { token: string } }).invitation?.token ?? "";
			const accept = (key: string) =>
				as("gina").execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token,
					idempotencyKey: key,
				});
			const before = await writerEvidence(fx);
			await teamProjection(fx, "t-b4", { eligible: false });
			expect(await accept("b4-1")).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
			await teamProjection(fx, "t-b4", {
				expiresAt: new Date(Date.now() - 3_600_000).toISOString(),
			});
			expect(await accept("b4-2")).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
			expect(await writerEvidence(fx)).toEqual(before);
			await teamProjection(fx, "t-b4", { groups: '{"x":1}' });
			// C0-1: malformed team projection ⇒ thrown typed `identity_unavailable`, no effect.
			await expectHierarchyRefusal(accept("b4-3"), "identity_unavailable");
			expect(await writerEvidence(fx)).toEqual(before);
			await teamProjection(fx, "t-b4");
			expect(await accept("b4-4")).toMatchObject({ ok: true, code: "APPLIED" });
			expect((await writerEvidence(fx)).members).toContainEqual({
				resource_id: "f2",
				subject_type: "team",
				subject_id: "t-b4",
				role: "reader",
			});
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"target classification: physically absent ⇒ ordinary outcome after tenant/identity; extant link-less ⇒ typed corrupt",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			await fx.setIdentity("gina", []);
			await fx.q(
				`INSERT INTO "${fx.schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes)
VALUES ($1, 'user', 'mallory', true, 1, '[]'::jsonb, '{"x":1}'::jsonb, '{}'::jsonb)`,
				[TENANT],
			);
			const grant = (actor: string, type: string, id: string, key: string) =>
				as(actor).execute({
					kind: "grantRole",
					resource: ref(type, id),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: key,
				});
			const accept = (id: string, key: string) =>
				as("gina").execute({
					kind: "acceptInvitation",
					resource: ref("folder", id),
					token: "nope.secret-0123456789abcdef",
					idempotencyKey: key,
				});
			const revokeInvitation = (id: string, key: string) =>
				as("alice").execute({
					kind: "revokeInvitation",
					resource: ref("folder", id),
					invitationId: "nope",
					idempotencyKey: key,
				});
			const read = (actor: string, type: string, id: string) =>
				refusal(as(actor).authorize({ resource: ref(type, id), action: "read" }));
			const permissions = (actor: string, type: string, id: string) =>
				refusal(as(actor).permissions({ resource: ref(type, id) }));
			const before = await writerEvidence(fx);
			// 1. Physically absent target: the ordinary uniform outcomes, never a tenant outage.
			expect(await grant("alice", "folder", "nope", "m1")).toMatchObject({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(await accept("nope", "m2")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			expect(await revokeInvitation("nope", "m3")).toMatchObject({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(await read("alice", "folder", "nope")).toMatchObject({ resolved: { allowed: false } });
			expect(await permissions("alice", "folder", "nope")).not.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
			});
			// Identity precedence: ineligible ⇒ ordinary NOT_TENANT_MEMBER; malformed ⇒ typed.
			expect(await grant("erin", "folder", "nope", "m4")).toMatchObject({
				ok: false,
				code: "NOT_TENANT_MEMBER",
			});
			// C0-1: writers raise the same thrown typed reason the read reports.
			await expectHierarchyRefusal(
				grant("mallory", "folder", "nope", "m5"),
				"identity_unavailable",
			);
			expect(await read("mallory", "folder", "nope")).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
			expect(await writerEvidence(fx)).toEqual(before);
			// A stale reference after a lifecycle delete (physical row removed too): no outage.
			const d1 = await fx.revisionOf("document", "d1");
			expect(
				await fx.as("alice").delete({
					resource: ref("document", "d1"),
					expectedResourceVersion: d1?.version ?? "",
					expectedSharingRevision: d1?.revision ?? "",
					idempotencyKey: "del-d1",
					idempotencyFingerprint: "fp",
					occurredAt: new Date(),
					deleteResource: fx.deleteRow("document", "d1"),
				}),
			).toMatchObject({ status: "applied" });
			expect(await read("alice", "document", "d1")).toMatchObject({ resolved: { allowed: false } });
			expect(await grant("alice", "document", "d1", "m6")).toMatchObject({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			// 2. Extant physical row of an ACTIVE enrolled type with an ABSENT link: corruption, typed.
			await fx.q(
				`INSERT INTO "${fx.schema}".folder (workspace_id, id, version) VALUES ($1, 'f-unlinked', 'v1')`,
				[TENANT],
			);
			const settled = await writerEvidence(fx);
			await expectHierarchyRefusal(grant("alice", "folder", "f-unlinked", "m7"), "corrupt");
			await expectHierarchyRefusal(accept("f-unlinked", "m8"), "corrupt");
			expect(await read("alice", "folder", "f-unlinked")).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "corrupt",
			});
			expect(await permissions("alice", "folder", "f-unlinked")).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "corrupt",
			});
			// A PRESENT but broken chain (TEST-ONLY corruption: f3 re-pointed under folder f1, an
			// undeclared folder→folder edge) stays typed as well, never privacy-mapped.
			await fx.q(
				`UPDATE ${quote(fx.tables.link)} SET parent_type = 'folder', parent_id = 'f1' WHERE tenant_id = $1 AND resource_type = 'folder' AND resource_id = 'f3'`,
				[TENANT],
			);
			await expectHierarchyRefusal(grant("alice", "folder", "f3", "m7b"), "corrupt");
			expect(await read("alice", "folder", "f3")).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "corrupt",
			});
			expect(await writerEvidence(fx)).toEqual(settled);
			// 3. Tenant-level unavailability outranks both (protocol floor raised).
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 2`);
			for (const id of ["nope", "f-unlinked"]) {
				await expectHierarchyRefusal(grant("alice", "folder", id, `m9-${id}`), "protocol_floor");
				expect(await read("alice", "folder", id)).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "protocol_floor",
				});
			}
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 1`);
			expect(await writerEvidence(fx)).toEqual(settled);
			const badHealth = async (reason: string) => {
				for (const id of ["nope", "f-unlinked"]) {
					await expectHierarchyRefusal(grant("alice", "folder", id, `bh-${reason}-${id}`), reason);
					await expectHierarchyRefusal(accept(id, `bha-${reason}-${id}`), reason);
					expect(await read("alice", "folder", id)).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason,
					});
				}
				expect(await writerEvidence(fx)).toEqual(settled);
			};
			// 4. Bad H (TEST-ONLY: the link→H FK dropped in this schema so the row can be removed).
			const hTable = quote(fx.tables.hierarchyTenant);
			const linkTable = quote(fx.tables.link);
			for (const row of await fx.q(
				`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND confrelid = $2::regclass`,
				[linkTable, hTable],
			))
				await fx.q(
					`ALTER TABLE ${linkTable} DROP CONSTRAINT ${quoteIdentifier((row as { conname: string }).conname)}`,
				);
			const [savedH] = await fx.q(
				`SELECT row_to_json(h)::text AS row FROM ${hTable} h WHERE tenant_id = $1`,
				[TENANT],
			);
			await fx.q(`DELETE FROM ${hTable} WHERE tenant_id = $1`, [TENANT]);
			await badHealth("corrupt");
			await fx.q(
				`INSERT INTO ${hTable} SELECT * FROM json_populate_record(NULL::${hTable}, $1::text::json)`,
				[(savedH as { row: string }).row],
			);
			expect(await grant("alice", "folder", "nope", "bh-restored")).toMatchObject({
				code: "NOT_FOUND_OR_DENIED",
			});
			// 5. Replaced bootstrap (new incarnation).
			await fx.q(`UPDATE "${fx.schema}".tenant_admin SET incarnation = '2'`);
			await badHealth("corrupt");
			await fx.q(`UPDATE "${fx.schema}".tenant_admin SET incarnation = '1'`);
			expect(await grant("alice", "folder", "nope", "bb-restored")).toMatchObject({
				code: "NOT_FOUND_OR_DENIED",
			});
		} finally {
			await fx.close();
		}
	},
	120_000,
);

postgresTest(
	"orphan classification: surviving link + deleted application row ⇒ typed corrupt on writers and reads; both-absent stays ordinary",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			await fx.setIdentity("gina", []);
			// A real linked folder created through the owning command, then its application row deleted
			// directly (C1 out-of-band delete; production constraints untouched): the link survives.
			expect(
				await fx.as("alice").create({
					resource: ref("folder", "f-orphan"),
					parent: ref("workspace", "w1"),
					occurredAt: new Date(),
					createResource: fx.insertRow("folder", "f-orphan"),
				}),
			).toMatchObject({ status: "applied" });
			await fx.q(`DELETE FROM "${fx.schema}".folder WHERE workspace_id = $1 AND id = 'f-orphan'`, [
				TENANT,
			]);
			expect(
				await fx.q(
					`SELECT resource_id FROM ${quote(fx.tables.link)} WHERE tenant_id = $1 AND resource_type = 'folder' AND resource_id = 'f-orphan'`,
					[TENANT],
				),
			).toHaveLength(1);
			const settled = await writerEvidence(fx);
			const id = "f-orphan";
			for (const run of [
				() =>
					as("alice").execute({
						kind: "grantRole",
						resource: ref("folder", id),
						subject: user("gina"),
						role: "viewer",
						idempotencyKey: "orph-g",
					}),
				() =>
					as("gina").execute({
						kind: "acceptInvitation",
						resource: ref("folder", id),
						token: "nope.secret-0123456789abcdef",
						idempotencyKey: "orph-a",
					}),
				() =>
					as("alice").execute({
						kind: "revokeInvitation",
						resource: ref("folder", id),
						invitationId: "nope",
						idempotencyKey: "orph-r",
					}),
				() =>
					as("alice").execute({
						kind: "revokeMember",
						resource: ref("folder", id),
						subject: user("gina"),
						idempotencyKey: "orph-v",
					}),
				// Ineligible actor: the orphan is still typed (decided before identity/privacy).
				() =>
					as("erin").execute({
						kind: "grantRole",
						resource: ref("folder", id),
						subject: user("gina"),
						role: "viewer",
						idempotencyKey: "orph-e",
					}),
			])
				// C0-1: every writer raises the thrown typed `corrupt` (no effect, checked below).
				await expectHierarchyRefusal(run(), "corrupt");
			expect(
				await refusal(
					as("alice").authorize({ resource: ref("folder", "f-orphan"), action: "read" }),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			expect(
				await refusal(as("alice").permissions({ resource: ref("folder", "f-orphan") })),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			// An ineligible actor does not turn the orphan into ordinary privacy either.
			expect(
				await refusal(
					as("erin").authorize({ resource: ref("folder", "f-orphan"), action: "read" }),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			expect(await writerEvidence(fx)).toEqual(settled);
			// True both-absent stays the ordinary privacy answer, identity precedence kept.
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "never-existed"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "abs-alice",
				}),
			).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			expect(
				await as("erin").execute({
					kind: "grantRole",
					resource: ref("folder", "never-existed"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "abs-erin",
				}),
			).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
			expect(
				await refusal(
					as("alice").authorize({ resource: ref("folder", "never-existed"), action: "read" }),
				),
			).toMatchObject({ resolved: { allowed: false } });
			// Tenant-level unavailability outranks the orphan answer.
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 2`);
			expect(
				await refusal(
					as("alice").authorize({ resource: ref("folder", "f-orphan"), action: "read" }),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "protocol_floor" });
			await fx.q(`UPDATE ${quote(fx.tables.admission)} SET protocol_floor = 1`);
			// Replaced bootstrap outranks it too (writer and read).
			await fx.q(`UPDATE "${fx.schema}".tenant_admin SET incarnation = '2'`);
			expect(
				await refusal(
					as("alice").authorize({ resource: ref("folder", "f-orphan"), action: "read" }),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			await fx.q(`UPDATE "${fx.schema}".tenant_admin SET incarnation = '1'`);
			expect(await writerEvidence(fx)).toEqual(settled);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"B2 precedence: a stale policy receipt outranks an absent target and an extant link-less one (writer + read)",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			await fx.setIdentity("gina", []);
			// A newer policy activated (on a healthy tenant), THEN the extant link-less corruption.
			expect(
				await publish(
					fx.store,
					definePolicy({
						...policy,
						version: "2",
						roles: {
							...policy.roles,
							folder_auditor: {
								scope: "folder",
								rules: [{ effect: "allow", permission: "folder:read" }],
							},
						},
					} as never),
				),
			).toMatchObject({ status: "activated" });
			await fx.q(
				`INSERT INTO "${fx.schema}".folder (workspace_id, id, version) VALUES ($1, 'f-unlinked', 'v1')`,
				[TENANT],
			);
			const before = await writerEvidence(fx);
			for (const id of ["nope", "f-unlinked"]) {
				// C0-1: writers raise the thrown typed `policy_incompatible`, matching the read.
				await expectHierarchyRefusal(
					as("alice").execute({
						kind: "grantRole",
						resource: ref("folder", id),
						subject: user("gina"),
						role: "viewer",
						idempotencyKey: `sp-${id}`,
					}),
					"policy_incompatible",
				);
				await expectHierarchyRefusal(
					as("gina").execute({
						kind: "acceptInvitation",
						resource: ref("folder", id),
						token: "nope.secret-0123456789abcdef",
						idempotencyKey: `spa-${id}`,
					}),
					"policy_incompatible",
				);
				expect(
					await refusal(as("alice").authorize({ resource: ref("folder", id), action: "read" })),
				).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
			}
			expect(await writerEvidence(fx)).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"B3: a malformed uuid resource id on an ACTIVE enrolled uuid family never reaches replay SQL",
	async () => {
		const fx = await setup({ uuidDocuments: true });
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			await fx.setIdentity("gina", []);
			const trace = tracePool(fx.pool);
			const before = await writerEvidence(fx);
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("document", "not-a-uuid"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "b3-1",
				}),
			).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			expect(
				await as("gina").execute({
					kind: "acceptInvitation",
					resource: ref("document", "not-a-uuid"),
					token: "nope.secret-0123456789abcdef",
					idempotencyKey: "b3-2",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			// No statement carried the malformed id as a (cast) parameter.
			expect(
				trace.statements.filter((statement) => statement.values.includes("not-a-uuid")),
			).toEqual([]);
			expect(await writerEvidence(fx)).toEqual(before);
			// Positive control on the same family: the real uuid document applies.
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("document", fx.D1),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "b3-3",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		} finally {
			await fx.close();
		}
	},
	60_000,
);

postgresTest(
	"T1/EW1: the SAME writers apply with H; without the H row they stop at H (zero later statements)",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			for (const id of ["gina", "hank"]) await fx.setIdentity(id, []);
			const issue = async (subject: string, key: string) => {
				const issued = await as("alice").execute({
					kind: "issueInvitation",
					resource: ref("folder", "f2"),
					recipient: { type: "subject", subject: user(subject) },
					role: "reader",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: key,
				} as never);
				expect(issued).toMatchObject({ ok: true, code: "APPLIED" });
				return (issued as { invitation?: { token: string } }).invitation?.token ?? "";
			};
			const token = await issue("gina", "i-1");
			const revocable = (await issue("hank", "i-2")).split(".")[0] ?? "";
			const attempts = [
				() =>
					as("alice").execute({
						kind: "grantRole",
						resource: ref("folder", "f1"),
						subject: user("hank"),
						role: "viewer",
						idempotencyKey: "h1",
					}),
				() =>
					as("gina").execute({
						kind: "acceptInvitation",
						resource: ref("folder", "f2"),
						token,
						idempotencyKey: "h2",
					}),
				() =>
					as("alice").execute({
						kind: "revokeInvitation",
						resource: ref("folder", "f2"),
						invitationId: revocable,
						idempotencyKey: "h3",
					}),
			];
			// TEST-ONLY corruption: the link→H foreign key forbids removing a linked tenant's H row, so
			// this schema-local fixture drops it, then removes (and later restores) the exact H row.
			const hTable = quote(fx.tables.hierarchyTenant);
			const linkTable = quote(fx.tables.link);
			for (const row of await fx.q(
				`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND confrelid = $2::regclass`,
				[linkTable, hTable],
			))
				await fx.q(
					`ALTER TABLE ${linkTable} DROP CONSTRAINT ${quoteIdentifier((row as { conname: string }).conname)}`,
				);
			const [saved] = await fx.q(
				`SELECT row_to_json(h)::text AS row FROM ${hTable} h WHERE tenant_id = $1`,
				[TENANT],
			);
			await fx.q(`DELETE FROM ${hTable} WHERE tenant_id = $1`, [TENANT]);
			const before = await writerEvidence(fx);
			const trace = tracePool(fx.pool);
			for (const attempt of attempts) {
				trace.statements.length = 0;
				// C0-1: the missing H row raises the thrown typed `corrupt` at H.
				await expectHierarchyRefusal(attempt(), "corrupt");
				const hAt = trace.statements.findIndex(
					(statement) => statement.text.includes(hTable) && /\bfor share\b/i.test(statement.text),
				);
				expect(hAt).toBeGreaterThanOrEqual(0);
				// Nothing after the H read but the rollback: no R, G/T, identity, planner, DS, P, effect.
				expect(trace.statements.slice(hAt + 1).map((statement) => statement.text.trim())).toEqual([
					"ROLLBACK",
				]);
			}
			expect(await writerEvidence(fx)).toEqual(before);
			// The H row restored: the very same commands apply.
			await fx.q(
				`INSERT INTO ${hTable} SELECT * FROM json_populate_record(NULL::${hTable}, $1::text::json)`,
				[(saved as { row: string }).row],
			);
			for (const attempt of attempts) expect(await attempt()).toMatchObject({ ok: true });
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"DS-4 expiry shortening: owner-only lift, owner still DS-2-gated; equal/later/removed not a lift; exact µs",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			const members = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			await fx.setIdentity("hank", []);
			const change = (actor: string, role: string, expiresAt: Date | null, key: string) =>
				as(actor).execute({
					kind: "changeRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role,
					expiresAt,
					idempotencyKey: key,
				});
			const stored = async () =>
				(
					await fx.q(
						`SELECT role, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires FROM ${members} WHERE tenant_id = $1 AND resource_id = 'f2' AND subject_id = 'hank'`,
						[TENANT],
					)
				)[0];
			// alice (genuine above-f2 allow, no deny) hands hank the deny-carrying reaching `mixed`.
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "mixed",
					idempotencyKey: "g-mixed",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			const base = Math.floor(Date.now() / 1000) * 1000 + 7_200_000;
			const at = (offset: number) => new Date(base + offset);
			const before = await writerEvidence(fx);
			// No old expiry → finite: a lift. Non-owner ⇒ unsupported; owner WITHOUT a reaching allow ⇒
			// FORBIDDEN (owner recovery is not a DS-2 exemption).
			expect(await change("alice", "mixed", at(1000), "x1")).toMatchObject({
				ok: false,
				code: "INHERITED_SCOPE_UNSUPPORTED",
			});
			expect(await change("owner", "mixed", at(1000), "x2")).toMatchObject({
				ok: false,
				code: "FORBIDDEN",
			});
			expect(await writerEvidence(fx)).toEqual(before);
			// The owner WITH a genuine above-f2 reaching allow (DS-2 valid): the lift applies.
			await fx.setIdentity("owner", admin);
			expect(await change("owner", "mixed", at(1000), "x3")).toMatchObject({ ok: true });
			expect(await stored()).toEqual({
				role: "mixed",
				expires: `${at(1000).toISOString().slice(0, 19)}.000000Z`,
			});
			// Equal and later finite expiry are not a lift: the non-owner applies them.
			expect(await change("alice", "mixed", at(1000), "x4")).toMatchObject({ ok: true });
			expect(await change("alice", "mixed", at(2000), "x5")).toMatchObject({ ok: true });
			// Strictly earlier finite expiry is a lift: the non-owner is refused.
			expect(await change("alice", "mixed", at(1500), "x6")).toMatchObject({
				ok: false,
				code: "INHERITED_SCOPE_UNSUPPORTED",
			});
			// Removing the expiry is not a lift.
			expect(await change("alice", "mixed", null, "x7")).toMatchObject({ ok: true });
			expect(await stored()).toEqual({ role: "mixed", expires: null });
			// Exact database precision: stored .123999 vs new .123000 is strictly earlier (a lift) — a
			// millisecond-truncated comparison would call it equal; exact .123000 equality is not.
			const second = at(3000).toISOString().slice(0, 19);
			const setStored = (fraction: string) =>
				fx.q(
					`UPDATE ${members} SET expires_at = $2::timestamptz WHERE tenant_id = $1 AND resource_id = 'f2' AND subject_id = 'hank'`,
					[TENANT, `${second}.${fraction}Z`],
				);
			await setStored("123999");
			expect(await change("alice", "mixed", at(3123), "x8")).toMatchObject({
				ok: false,
				code: "INHERITED_SCOPE_UNSUPPORTED",
			});
			expect(await stored()).toEqual({ role: "mixed", expires: `${second}.123999Z` });
			await setStored("123000");
			expect(await change("alice", "mixed", at(3123), "x9")).toMatchObject({ ok: true });
			// Role-based deny removal by a non-owner is unchanged (mixed → reader drops a deny).
			expect(await change("alice", "reader", null, "x10")).toMatchObject({
				ok: false,
				code: "INHERITED_SCOPE_UNSUPPORTED",
			});
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"lock trace + seal: every writer family in canonical order; an identity expiring before the seal refuses",
	async () => {
		const fx = await setup();
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			for (const id of ["gina", "hank"]) await fx.setIdentity(id, []);
			const trace = tracePool(fx.pool);
			const traced = async (
				label: string,
				run: () => Promise<unknown>,
				expected: Record<string, unknown>,
				ranks: readonly number[],
			) => {
				trace.statements.length = 0;
				const result = await run();
				expect({ label, result }).toMatchObject({ label, result: expected });
				const locks = lockRanks(trace.statements);
				expectCanonicalOrder(locks);
				const seen = new Set(locks.map((item) => item.rank));
				for (const rank of ranks)
					expect({ label, rank, seen: seen.has(rank) }).toEqual({
						label,
						rank,
						seen: true,
					});
				return result;
			};
			const all = [1, 2, 3, 4, 5, 6, 7, 8, 9];
			await traced(
				"grant",
				() =>
					as("alice").execute({
						kind: "grantRole",
						resource: ref("folder", "f1"),
						subject: user("hank"),
						role: "viewer",
						idempotencyKey: "tr-1",
					}),
				{ ok: true },
				all,
			);
			await traced(
				"change",
				() =>
					as("alice").execute({
						kind: "changeRole",
						resource: ref("folder", "f1"),
						subject: user("hank"),
						role: "reader",
						idempotencyKey: "tr-2",
					}),
				{ ok: true },
				all,
			);
			await traced(
				"revoke",
				() =>
					as("alice").execute({
						kind: "revokeMember",
						resource: ref("folder", "f1"),
						subject: user("hank"),
						idempotencyKey: "tr-3",
					}),
				{ ok: true },
				all,
			);
			const issued = (await traced(
				"issue",
				() =>
					as("alice").execute({
						kind: "issueInvitation",
						resource: ref("folder", "f2"),
						recipient: { type: "subject", subject: user("gina") },
						role: "reader",
						expiresAt: new Date(Date.now() + 3_600_000),
						idempotencyKey: "tr-4",
					} as never),
				{ ok: true },
				all,
			)) as { invitation?: { token: string } };
			const token = issued.invitation?.token ?? "";
			await traced(
				"accept",
				() =>
					as("gina").execute({
						kind: "acceptInvitation",
						resource: ref("folder", "f2"),
						token,
						idempotencyKey: "tr-5",
					}),
				{ ok: true },
				all,
			);
			const second = (await as("alice").execute({
				kind: "issueInvitation",
				resource: ref("folder", "f2"),
				recipient: { type: "subject", subject: user("hank") },
				role: "viewer",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "tr-6",
			} as never)) as { invitation?: { token: string } };
			await traced(
				"revokeInvitation",
				() =>
					as("alice").execute({
						kind: "revokeInvitation",
						resource: ref("folder", "f2"),
						invitationId: (second.invitation?.token ?? "").split(".")[0] ?? "",
						idempotencyKey: "tr-7",
					}),
				{ ok: true },
				all,
			);
			// Transfer at the non-inheriting enrolled scope (document): a real owner change.
			await traced(
				"transfer",
				() =>
					as("owner").execute({
						kind: "transferOwnership",
						resource: ref("document", "d1"),
						to: user("gina"),
						idempotencyKey: "tr-8",
					}),
				{ ok: true, code: "APPLIED" },
				all,
			);
			// Seal: the actor's projection expires between the decision and the seal (sleep injected at
			// the real idempotency INSERT) ⇒ rejected, no member row, no J row.
			const members = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
			await fx.setIdentity("alice", admin, {
				expiresAt: new Date(Date.now() + 1_500).toISOString(),
			});
			trace.hook = async (text) => {
				if (/insert into/i.test(text) && text.includes("_rolebook_idempotency"))
					await Bun.sleep(1_700);
			};
			await expect(
				as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					expiresAt: new Date(Date.now() + 1000),
					idempotencyKey: "seal-1",
				}),
			).rejects.toThrow();
			trace.hook = undefined;
			expect(
				await fx.q(`SELECT 1 FROM ${members} WHERE resource_id = 'f1' AND subject_id = 'gina'`),
			).toEqual([]);
			expect((await writerEvidence(fx)).j).not.toContainEqual({ idempotency_key: "seal-1" });
		} finally {
			await fx.close();
		}
	},
	90_000,
);

/**
 * C0-3 (stale command graph): a stale command graph must never quarantine.
 * G2 re-parents `document` directly under `workspace` (document→workspace is legal only in G2;
 * Sharing forbids recursive Sharing types). The command digest is graph-independent, so a facade
 * built from G1 carries the SAME configuration generation; only the pre-walk current-policy/graph
 * proof separates it from the active G2. Folder-scoped roles drop their document rules in G2.
 */
const policyG2 = definePolicy({
	...policy,
	version: "2",
	resources: {
		...policy.resources,
		document: { parent: "workspace", actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		...policy.roles,
		folder_reader: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		folder_restricted: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		folder_mixed: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
} as never) as unknown as typeof policy;

type CommandFixture = Awaited<ReturnType<typeof setup>>;
const c03Control = async (fx: CommandFixture) => ({
	snapshot: await fx.snapshot(),
	a: await fx.q(
		`SELECT state, resumes_state, lifecycle_generation::text AS lifecycle, receipt_digest, quarantine_type, quarantine_id, quarantine_reason FROM ${quote(fx.tables.admission)}`,
	),
	b: await fx.q(
		`SELECT tenant_id, revision::text AS revision, enrollment_lifecycle::text AS sticky FROM ${quote(fx.tables.barrier)} ORDER BY 1`,
	),
});

postgresTest(
	"C0-3: a G1 facade against active G2 — create/move/delete refuse policy_incompatible before any walk; store helpers too; G2 applies",
	async () => {
		const fx = await setup({ activePolicy: policyG2 });
		try {
			// A G2-valid chain through the CURRENT facade: document dn directly under workspace w1.
			expect(
				await fx.as("alice").create({
					resource: ref("document", "dn"),
					parent: ref("workspace", "w1"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "dn"),
				}),
			).toMatchObject({ status: "applied" });
			const stale = fx
				.facadeFor(fx.sharing, { policy })
				.forTenant({ tenantId: TENANT, actor: user("alice") });
			const before = await c03Control(fx);
			expect(before.a).toEqual([
				expect.objectContaining({ state: "active", quarantine_reason: null }),
			]);
			const dn = await fx.revisionOf("document", "dn");
			// dn→w1 is undeclared under G1: before C0-3 a stale move/delete walk over dn labelled the
			// tenant corrupt and its separate confirmation quarantined it.
			for (const attempt of [
				() =>
					stale.create({
						resource: ref("document", "dz"),
						parent: ref("workspace", "w2"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "dz"),
					}),
				() =>
					stale.move({
						resource: ref("document", "dn"),
						parent: ref("folder", "f1"),
						expectedResourceVersion: dn?.version ?? "",
						expectedSharingRevision: dn?.revision ?? "",
					}),
				() =>
					stale.delete({
						resource: ref("document", "dn"),
						expectedResourceVersion: dn?.version ?? "",
						expectedSharingRevision: dn?.revision ?? "",
						idempotencyKey: "stale-delete",
						idempotencyFingerprint: "fp",
						occurredAt: new Date(),
						deleteResource: fx.deleteRow("document", "dn"),
					}),
			]) {
				await expectHierarchyRefusal(attempt(), "policy_incompatible");
				expect(await c03Control(fx)).toEqual(before);
			}
			// The unexported store helpers with the stale graph: the same closed refusal, no write.
			const activeState = { authorityEpoch: EPOCH, states: ["active"] as const };
			await expectHierarchyRefusal(
				fx.hierarchy.structure(graph, TENANT, activeState, {
					kind: "delete",
					target: ref("document", "dn"),
				}),
				"policy_incompatible",
			);
			await expectHierarchyRefusal(
				fx.hierarchy.confirmQuarantine(graph, TENANT, EPOCH, ref("document", "dn")),
				"policy_incompatible",
			);
			expect(await c03Control(fx)).toEqual(before);
			expect(
				await fx.hierarchy.confirmQuarantine(fx.activeGraph, TENANT, EPOCH, ref("document", "dn")),
			).toEqual({ status: "not_corrupt" });
			// Healthy: the current G2 facade applies create, move and delete.
			expect(
				await fx.as("alice").create({
					resource: ref("document", "dz"),
					parent: ref("workspace", "w2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "dz"),
				}),
			).toMatchObject({ status: "applied" });
			expect(
				await fx.as("alice").move({
					resource: ref("document", "dn"),
					parent: ref("workspace", "w2"),
					expectedResourceVersion: dn?.version ?? "",
					expectedSharingRevision: dn?.revision ?? "",
				}),
			).toMatchObject({ status: "applied" });
			const moved = await fx.revisionOf("document", "dn");
			expect(
				await fx.as("alice").delete({
					resource: ref("document", "dn"),
					expectedResourceVersion: moved?.version ?? "",
					expectedSharingRevision: moved?.revision ?? "",
					idempotencyKey: "g2-delete",
					idempotencyFingerprint: "fp",
					occurredAt: new Date(),
					deleteResource: fx.deleteRow("document", "dn"),
				}),
			).toMatchObject({ status: "applied" });
			expect((await c03Control(fx)).a).toEqual([
				expect.objectContaining({ state: "active", quarantine_reason: null }),
			]);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

/**
 * A facade whose adapters AND policy store share ONE checked executor, `createPgExecutor` over a
 * gated pool-connect seam of the fixture pool (commands require one checked executor; the seam is
 * below it, so nothing bypasses the executor's provenance). The seam observes each checked-out
 * connection's own transaction statements: while a hook is armed, the first transaction that
 * BEGINs and then ROLLs BACK is the detecting command transaction (`detected-corrupt`). The hook
 * then runs ONCE, immediately before the NEXT connection is acquired, which is the separate
 * confirmation transaction of R6 §7. A throwing hook makes that `connect()` reject, so the
 * confirmation never opens.
 */
async function gatedPostgresFacade(fx: CommandFixture) {
	const gate: {
		detected: boolean;
		hook?: (() => Promise<void>) | undefined;
		/** How many times the seam has run a hook (it must be at most once per arming). */
		hookRuns: number;
		/** Ordered evidence: detection, the hook, then the confirmation transaction's outcome. */
		events: string[];
	} = { detected: false, hookRuns: 0, events: [] };
	const gatedPool: PgPoolSource = {
		async connect() {
			const hook = gate.detected ? gate.hook : undefined;
			if (hook) {
				gate.hook = undefined;
				gate.hookRuns++;
				await hook();
				gate.events.push("hook-done");
			}
			const client = await fx.pool.connect();
			// Only a connection acquired while a hook is armed (and nothing detected yet) can mark
			// detection; only the connection acquired right after the hook is the confirmation.
			const watching = gate.hook !== undefined && !gate.detected;
			const confirming = hook !== undefined;
			let begun = false;
			return {
				async query(sql: string, values?: unknown[]) {
					if (sql.startsWith("BEGIN")) begun = true;
					const value = await client.query(sql, values);
					if (begun && sql === "ROLLBACK") {
						if (watching && !gate.detected) {
							gate.detected = true;
							gate.events.push("detected-corrupt");
						} else if (confirming) gate.events.push("confirmation-rolled-back");
					}
					if (begun && sql === "COMMIT" && confirming)
						gate.events.push(
							`confirmation-${value.command === "COMMIT" ? "committed" : "rolled-back"}`,
						);
					return value;
				},
				release: (error?: Error | boolean) => client.release(error),
				on: (event: "error", listener: (error: Error) => void) => client.on(event, listener),
				removeListener: (event: "error", listener: (error: Error) => void) =>
					client.removeListener(event, listener),
			};
		},
	};
	const gated = createPgExecutor(gatedPool);
	const resources = Object.fromEntries(
		TYPES.map((type) => {
			const adapter = createPostgresSharingAdapter({
				executor: gated,
				resource: fx.descriptors[type],
				lockEligibleSubjects: fx.projection.lockEligibleSubjects,
				fencePolicy: createPostgresPolicyFence({ schema: fx.schema }),
			});
			configurePostgresAdapterHierarchyReads(adapter, {
				authorityEpoch: EPOCH,
				configurationGeneration: fx.generation,
				identity: fx.projection.identity,
				fences: fx.projection,
				bootstrap: fx.bootstrapProvider,
			});
			return [type, sharingConfig(type, adapter)];
		}),
	);
	const sharing = await createVersionedSharing({
		definition: defineSharing({ policy, resources: resources as never }),
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: createPostgresPolicyStore({ executor: gated, schema: fx.schema }),
	});
	return {
		gate,
		as: (id: string) =>
			fx.facadeFor(sharing as never).forTenant({ tenantId: TENANT, actor: user(id) }),
	};
}

// TEST-ONLY corruption: f3's ancestor w2 recorded at height 0 (below its child) — detected by the
// walk as `height_below_child`, while publication's HW-8 parent-type scan still accepts every
// stored edge (so a publication can land between detection and confirmation).
const corruptW2Height = (fx: CommandFixture) =>
	fx.q(
		`UPDATE ${quote(fx.tables.link)} SET subtree_height = 0 WHERE tenant_id = $1 AND resource_type = 'workspace' AND resource_id = 'w2'`,
		[TENANT],
	);
const createUnderF3 = (facade: Awaited<ReturnType<typeof gatedPostgresFacade>>, id: string) =>
	facade.as("alice").create({
		resource: ref("document", id),
		parent: ref("folder", "f3"),
		occurredAt: new Date(),
		createResource: async () => "applied" as const,
	});

postgresTest(
	"C0-3: failed confirmation makes no quarantine claim; disjoint commands proceed; the same path re-detects and confirms",
	async () => {
		const fx = await setup();
		try {
			const facade = await gatedPostgresFacade(fx);
			await corruptW2Height(fx);
			facade.gate.hook = async () => {
				throw new Error("TEST: the confirmation transaction fails to open");
			};
			// Seam control: an armed hook never runs without a detection — a disjoint command (f2 → w1)
			// commits its own transaction and leaves the hook armed, unrun.
			expect(
				await facade.as("alice").create({
					resource: ref("document", "ok0"),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "ok0"),
				}),
			).toMatchObject({ status: "applied" });
			expect(facade.gate.events).toEqual([]);
			expect(facade.gate.hookRuns).toBe(0);
			expect(facade.gate.hook).toBeDefined();
			const before = await c03Control(fx);
			await expectHierarchyRefusal(createUnderF3(facade, "dc1"), "corrupt");
			expect(facade.gate.hook).toBeUndefined();
			expect(facade.gate.hookRuns).toBe(1);
			// The hook threw as the confirmation's connection was requested: it never opened.
			expect(facade.gate.events).toEqual(["detected-corrupt"]);
			expect(await c03Control(fx)).toEqual(before);
			// No global block: a disjoint command (f2 → w1, untouched by the corruption) applies.
			expect(
				await facade.as("alice").create({
					resource: ref("document", "ok1"),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: fx.insertRow("document", "ok1"),
				}),
			).toMatchObject({ status: "applied" });
			// The same path re-detects; its separate confirmation now commits the quarantine.
			facade.gate.detected = false;
			await expectHierarchyRefusal(createUnderF3(facade, "dc2"), "corrupt");
			// No hook was re-armed: the seam ran its hook exactly once in this test.
			expect(facade.gate.hookRuns).toBe(1);
			expect((await c03Control(fx)).a).toEqual([
				expect.objectContaining({
					state: "quarantined",
					resumes_state: "active",
					quarantine_type: "workspace",
					quarantine_id: "w2",
					quarantine_reason: "height_below_child",
				}),
			]);
			// Closure F6: the committed quarantine is observed by a LATER facade command (here a target
			// disjoint from the corruption): typed `quarantined`, its callback never runs, nothing changes.
			// (Contrast the failed-confirmation branch above, where the disjoint command applied.)
			const quarantined = await c03Control(fx);
			let callbackRan = false;
			await expectHierarchyRefusal(
				facade.as("alice").create({
					resource: ref("document", "dq"),
					parent: ref("folder", "f2"),
					occurredAt: new Date(),
					createResource: async (tx) => {
						callbackRan = true;
						return fx.insertRow("document", "dq")(tx);
					},
				}),
				"quarantined",
			);
			expect(callbackRan).toBe(false);
			expect(await c03Control(fx)).toEqual(quarantined);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

postgresTest(
	"C0-3: confirmation-policy race — a publication between detection and confirmation ⇒ no quarantine",
	async () => {
		const fx = await setup();
		try {
			const facade = await gatedPostgresFacade(fx);
			await corruptW2Height(fx);
			const before = await c03Control(fx);
			let published: unknown;
			// Any publication in the window: a role-only G2 (HW-8 accepts every stored link). Before
			// C0-3 the confirmation never consulted the current policy and quarantined anyway.
			facade.gate.hook = async () => {
				facade.gate.events.push("publishing");
				published = await publish(
					fx.store,
					definePolicy({
						...policy,
						version: "2",
						roles: {
							...policy.roles,
							folder_auditor: {
								scope: "folder",
								rules: [{ effect: "allow", permission: "folder:read" }],
							},
						},
					} as never),
				);
			};
			await expectHierarchyRefusal(createUnderF3(facade, "dr1"), "corrupt");
			// Publication sentinel + exact ordering: the stale detection, THEN the publication, THEN
			// the separate confirmation transaction, which refused on the now-current policy.
			expect(published).toMatchObject({ status: "activated", generation: "2" });
			// The confirmation transaction opened after the publication and rolled back (its typed
			// refusal is internal to the command; its reason is proved below by the same path and the
			// store helper, and its effect by the unchanged control rows).
			expect(facade.gate.events).toEqual([
				"detected-corrupt",
				"publishing",
				"hook-done",
				"confirmation-rolled-back",
			]);
			expect(facade.gate.hookRuns).toBe(1);
			expect(await c03Control(fx)).toEqual(before);
			await expectHierarchyRefusal(createUnderF3(facade, "dr2"), "policy_incompatible");
			await expectHierarchyRefusal(
				fx.hierarchy.confirmQuarantine(graph, TENANT, EPOCH, ref("folder", "f3")),
				"policy_incompatible",
			);
			expect(await c03Control(fx)).toEqual(before);
		} finally {
			await fx.close();
		}
	},
	90_000,
);

test.skipIf(!postgresTestUrl)(
	"enrolled governance refuses direct mutation and applies grant, change, revoke, and transfer",
	async () => {
		const fx = await setup();
		const tenantId = fx.tenant;
		const folderId = "f2";
		const plainFolderId = "f3";
		const target = user("frank");
		const heir = user("bob");
		type HierarchyType = (typeof TYPES)[number];
		const memberTable = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_member"`;
		const ownerTable = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_owner"`;
		const auditTable = `"${fx.schema}"."${fx.descriptors.folder.sharingTablePrefix}_rolebook_audit"`;
		try {
			const ordinaryOwner = fx.sharing.forTenant({ tenantId, actor: user("owner") });
			const ordinaryAlice = fx.sharing.forTenant({ tenantId, actor: user("alice") });
			const ordinaryMembers = async () =>
				(
					await fx.executor.query<{ role: string }>(
						`SELECT role FROM ${memberTable} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
						[tenantId, folderId, target.id],
					)
				).rows;
			expect(
				await ordinaryOwner.execute({
					kind: "grantRole",
					resource: { type: "folder", id: folderId },
					subject: target,
					role: "viewer",
					idempotencyKey: "ordinary-grant",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await ordinaryMembers()).toEqual([{ role: "viewer" }]);
			expect(
				await ordinaryOwner.execute({
					kind: "changeRole",
					resource: { type: "folder", id: folderId },
					subject: target,
					role: "reader",
					idempotencyKey: "ordinary-owner-change",
				}),
			).toEqual({ ok: false, code: "FORBIDDEN" });
			expect(await ordinaryMembers()).toEqual([{ role: "viewer" }]);
			expect(
				await ordinaryAlice.execute({
					kind: "changeRole",
					resource: { type: "folder", id: folderId },
					subject: target,
					role: "reader",
					idempotencyKey: "ordinary-change",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await ordinaryMembers()).toEqual([{ role: "reader" }]);
			expect(
				await ordinaryOwner.execute({
					kind: "revokeMember",
					resource: { type: "folder", id: folderId },
					subject: target,
					idempotencyKey: "ordinary-revoke",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await ordinaryMembers()).toEqual([]);
			await withSerializableRetry(fx.executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema: fx.schema, tablePrefix: "gov" });
			});
			const policyFence = createPostgresPolicyFence({ schema: fx.schema });
			const binding = { executor: fx.executor, policyFence, identity: remote };
			const activeRule = {
				policyRevision: "1",
				tenantRoleRevision: "0",
				governanceRuleId: "enrolled-rule",
				governanceRuleRevision: "rev-1",
				threshold: 1,
			};
			const govern = (type: HierarchyType) => {
				const configured = sharingConfig(type, {});
				return createPostgresGovernanceAttachment({
					executor: fx.executor,
					schema: fx.schema,
					tablePrefix: "gov",
					requestTtlMs: 3_600_000,
					restoreEpoch: "epoch-1",
					governingRule: () => activeRule,
					binding,
					eligibility: fx.projection.lockEligibleSubjects,
					policyFence,
					policyStore: fx.store,
					policy,
					sharing: {
						resourceType: type,
						memberRoles: configured.memberRoles,
						ownershipRole: configured.ownershipRole,
						management: {
							members: configured.management.members,
							ownership: configured.management.ownership,
						},
					},
				});
			};
			const adapt = (type: HierarchyType, governed: ReturnType<typeof govern>) => {
				const adapter = createPostgresSharingAdapter({
					executor: fx.executor,
					resource: fx.descriptors[type],
					fencePolicy: policyFence,
					...governed.adapterOptions,
				});
				configurePostgresAdapterHierarchyReads(adapter, {
					authorityEpoch: EPOCH,
					configurationGeneration: fx.generation,
					identity: fx.projection.identity,
					fences: fx.projection,
					bootstrap: fx.bootstrapProvider,
				});
				return adapter;
			};
			const resourcesFor = (governedByType: Record<HierarchyType, ReturnType<typeof govern>>) =>
				Object.fromEntries(
					TYPES.map((type) => [type, sharingConfig(type, adapt(type, governedByType[type]))]),
				);
			const governed = Object.fromEntries(TYPES.map((type) => [type, govern(type)])) as Record<
				HierarchyType,
				ReturnType<typeof govern>
			>;
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: resourcesFor(governed) as never,
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: fx.store,
				governance: governed.folder.attachment,
			});
			const ownerTenant = sharing.forTenant({ tenantId, actor: user("owner") });
			const aliceTenant = sharing.forTenant({ tenantId, actor: user("alice") });
			const ownerGovernance = ownerTenant.governance;
			const aliceGovernance = aliceTenant.governance;
			if (!ownerGovernance || !aliceGovernance) throw new Error("governance was not attached");
			const ownerIds = governanceRequestIds(tenantId, user("owner"));
			const aliceIds = governanceRequestIds(tenantId, user("alice"));
			expect(ownerIds("grant")).toBe(ownerIds("grant"));
			expect(ownerIds("grant")).not.toBe("grant");
			expect(ownerIds("grant")).not.toBe(ownerIds("change"));
			expect(ownerIds("grant")).not.toBe(aliceIds("grant"));

			const members = async (resourceId: string, subjectId: string) =>
				(
					await fx.executor.query<{ role: string }>(
						`SELECT role FROM ${memberTable} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
						[tenantId, resourceId, subjectId],
					)
				).rows;
			const owners = async (resourceId: string) =>
				(
					await fx.executor.query<{ subject_id: string }>(
						`SELECT subject_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
						[tenantId, resourceId],
					)
				).rows;
			const requestRows = async (requestId: string) =>
				(
					await fx.executor.query<{ request_id: string; requester_id: string }>(
						`SELECT request_id, requester_id FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2`,
						[tenantId, requestId],
					)
				).rows;
			const requestStatus = async (requestId: string) =>
				(
					await fx.executor.query<{ status: string }>(
						`SELECT status FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2`,
						[tenantId, requestId],
					)
				).rows;
			const approvals = async (requestId: string) =>
				(
					await fx.executor.query<{ approver_id: string }>(
						"SELECT approver_id FROM gov_governance_approval WHERE tenant_id = $1 AND request_id = $2 ORDER BY approver_id",
						[tenantId, requestId],
					)
				).rows;
			const ruleRow = async (requestId: string) => {
				const row = (
					await fx.executor.query<{
						governance_rule_revision: string;
						threshold: number | bigint | string;
						status: string;
					}>(
						"SELECT governance_rule_revision, threshold, status FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
						[tenantId, requestId],
					)
				).rows[0];
				if (!row) throw new Error("missing governance request");
				const threshold = Number(row.threshold);
				if (!Number.isSafeInteger(threshold)) throw new Error("missing governance threshold");
				return {
					governance_rule_revision: row.governance_rule_revision,
					threshold,
					status: row.status,
				};
			};
			const openRequests = async () =>
				(
					await fx.executor.query(
						"SELECT request_id FROM gov_governance_request WHERE tenant_id = $1 AND status = 'open'",
						[tenantId],
					)
				).rows;
			const storedKey = async (requestId: string) =>
				governanceExecutionKey(
					(
						await fx.executor.query<{ execution_key: unknown }>(
							`SELECT execution_key FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2`,
							[tenantId, requestId],
						)
					).rows,
					requestId,
				);
			const receipts = async (executionKey: string) =>
				(
					await fx.executor.query<{ kind: string }>(
						`SELECT kind FROM gov_governance_outcome WHERE tenant_id = $1 AND execution_key = $2`,
						[tenantId, executionKey],
					)
				).rows;
			const audits = async (executionKey: string) =>
				(
					await fx.executor.query<{ action: string }>(
						`SELECT action FROM ${auditTable} WHERE idempotency_key = $1`,
						[executionKey],
					)
				).rows;
			const consent = async (requestId: string) =>
				(
					await fx.executor.query<{ request_id: string; invalidation_reason: string | null }>(
						`SELECT request_id, invalidation_reason FROM gov_governance_owner_consent WHERE tenant_id = $1 AND request_id = $2`,
						[tenantId, requestId],
					)
				).rows;
			const resourceRef = async (resourceId: string) => {
				const row = (
					await fx.executor.query<{ incarnation_id: string }>(
						`SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
						[tenantId, resourceId],
					)
				).rows[0];
				if (!row?.incarnation_id) throw new Error("missing incarnation");
				return { type: "folder" as const, id: resourceId, incarnation: row.incarnation_id };
			};
			const revision = async (resourceId: string) => {
				const row = await fx.revisionOf("folder", resourceId);
				if (!row?.revision) throw new Error("missing sharing revision");
				return row.revision;
			};
			const ref = await resourceRef(folderId);
			const direct = async (
				command: Parameters<typeof ownerTenant.execute>[0],
				key: string,
				caller: typeof ownerTenant = ownerTenant,
			) => {
				expect(await caller.execute(command)).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
				expect(await audits(key)).toEqual([]);
			};
			await direct(
				{
					kind: "grantRole",
					resource: { type: "folder", id: folderId },
					subject: target,
					role: "viewer",
					idempotencyKey: "direct-grant",
				},
				"direct-grant",
			);
			expect(await members(folderId, target.id)).toEqual([]);
			expect(await owners(folderId)).toEqual([{ subject_id: "owner" }]);
			expect(
				(
					await fx.executor.query(
						`SELECT request_id FROM gov_governance_request WHERE tenant_id = $1`,
						[tenantId],
					)
				).rows,
			).toEqual([]);
			expect(
				(
					await fx.executor.query(
						`SELECT request_id FROM gov_governance_owner_consent WHERE tenant_id = $1`,
						[tenantId],
					)
				).rows,
			).toEqual([]);
			expect(
				await ownerGovernance.request({
					kind: "grantRole",
					requestId: "grant",
					resource: ref,
					target,
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "REFUSED" });
			expect(await requestRows("grant")).toEqual([]);

			const applyOnce = async (requestId: string, command: GovernanceCommand, action?: string) => {
				expect(await ownerGovernance.request(command)).toEqual({ status: "PENDING" });
				expect(await requestRows(requestId)).toEqual([
					{ request_id: requestId, requester_id: "owner" },
				]);
				expect(await aliceGovernance.approve(requestId)).toEqual({ status: "PENDING" });
				expect(await ownerGovernance.apply(requestId)).toEqual({ status: "APPLIED" });
				const executionKey = await storedKey(requestId);
				expect(await receipts(executionKey)).toEqual([{ kind: "receipt" }]);
				const recorded = await audits(executionKey);
				expect(recorded).toHaveLength(1);
				if (action) expect(recorded).toEqual([{ action }]);
				expect(await audits(requestId)).toEqual([]);
				expect(await ownerGovernance.apply(requestId)).toEqual({ status: "APPLIED" });
				expect(await receipts(executionKey)).toEqual([{ kind: "receipt" }]);
				expect(await audits(executionKey)).toEqual(recorded);
			};

			await fx.setIdentity("gina", admin, {
				expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
			});
			await fx.setIdentity("helen", admin);
			const ginaGovernance = sharing.forTenant({ tenantId, actor: user("gina") }).governance;
			const helenGovernance = sharing.forTenant({ tenantId, actor: user("helen") }).governance;
			if (!ginaGovernance || !helenGovernance) throw new Error("governance was not attached");
			const grantEnd = Date.now() + 1800000;
			const grantId = ownerIds("grant");
			expect(
				new Set([user("owner").id, target.id, user("alice").id, user("gina").id, user("helen").id])
					.size,
			).toBe(5);
			expect(await openRequests()).toEqual([]);
			activeRule.governanceRuleRevision = "rev-3";
			activeRule.threshold = 3;
			expect(
				await ownerGovernance.request({
					kind: "grantRole",
					requestId: grantId,
					resource: ref,
					target,
					role: "viewer",
					expiresAt: grantEnd,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await requestRows(grantId)).toEqual([{ request_id: grantId, requester_id: "owner" }]);
			expect(await ruleRow(grantId)).toEqual({
				governance_rule_revision: "rev-3",
				threshold: 3,
				status: "open",
			});
			expect(await members(folderId, target.id)).toEqual([]);
			expect(await aliceGovernance.approve(grantId)).toEqual({ status: "PENDING" });
			expect(await ginaGovernance.approve(grantId)).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(grantId)).toEqual({ status: "PENDING" });
			expect(await members(folderId, target.id)).toEqual([]);
			expect(await helenGovernance.approve(grantId)).toEqual({ status: "PENDING" });
			const grantApprovals = await approvals(grantId);
			expect(grantApprovals).toHaveLength(3);
			expect(grantApprovals).toEqual([
				{ approver_id: "alice" },
				{ approver_id: "gina" },
				{ approver_id: "helen" },
			]);
			// Effect-time fenceSeeds on this apply locks counted approvers through the native issuer.
			const grantEffectTrace = tracePool(fx.pool);
			expect(await ownerGovernance.apply(grantId)).toEqual({ status: "APPLIED" });
			expect(
				enrolledThresholdFenceEvidence(
					grantEffectTrace.statements.slice(),
					`${fx.descriptors.folder.sharingTablePrefix}_rolebook_idempotency`,
					tenantId,
					true,
				),
			).toEqual({
				idempotency: true,
				window: true,
				subjects: ["alice", "frank", "gina", "helen", "owner"],
			});
			expect(await members(folderId, target.id)).toEqual([{ role: "viewer" }]);
			const grantKey = await storedKey(grantId);
			expect(await receipts(grantKey)).toEqual([{ kind: "receipt" }]);
			const grantAudit = await audits(grantKey);
			expect(grantAudit).toEqual([{ action: "member.granted" }]);
			expect(await audits(grantId)).toEqual([]);
			expect(await ownerGovernance.apply(grantId)).toEqual({ status: "APPLIED" });
			expect(await receipts(grantKey)).toEqual([{ kind: "receipt" }]);
			expect(await audits(grantKey)).toEqual(grantAudit);
			expect(await openRequests()).toEqual([]);
			activeRule.threshold = 1;
			activeRule.governanceRuleRevision = "rev-1";
			expect(await ruleRow(grantId)).toEqual({
				governance_rule_revision: "rev-3",
				threshold: 3,
				status: "applied",
			});
			await direct(
				{
					kind: "changeRole",
					resource: { type: "folder", id: folderId },
					subject: target,
					role: "reader",
					idempotencyKey: "direct-change",
				},
				"direct-change",
				aliceTenant,
			);
			expect(await members(folderId, target.id)).toEqual([{ role: "viewer" }]);
			await applyOnce(
				ownerIds("change"),
				{
					kind: "changeRole",
					requestId: ownerIds("change"),
					resource: ref,
					target,
					role: "reader",
					expiresAt: null,
					prior: {
						kind: "membership",
						membershipId: governanceMembershipWitnessId(target),
						role: "viewer",
						expiresAt: grantEnd,
					},
				},
				"member.role_changed",
			);
			expect(await members(folderId, target.id)).toEqual([{ role: "reader" }]);
			expect(await ruleRow(ownerIds("change"))).toEqual({
				governance_rule_revision: "rev-1",
				threshold: 1,
				status: "applied",
			});
			await direct(
				{
					kind: "leave",
					resource: { type: "folder", id: folderId },
					idempotencyKey: "direct-leave",
				},
				"direct-leave",
				sharing.forTenant({ tenantId, actor: target }),
			);
			await direct(
				{
					kind: "revokeMember",
					resource: { type: "folder", id: folderId },
					subject: target,
					idempotencyKey: "direct-revoke",
				},
				"direct-revoke",
			);
			expect(await members(folderId, target.id)).toEqual([{ role: "reader" }]);
			await applyOnce(ownerIds("revoke"), {
				kind: "revokeMember",
				requestId: ownerIds("revoke"),
				resource: ref,
				target,
				prior: {
					kind: "membership",
					membershipId: governanceMembershipWitnessId(target),
					role: "reader",
					expiresAt: null,
				},
			});
			expect(await members(folderId, target.id)).toEqual([]);
			await direct(
				{
					kind: "transferOwnership",
					resource: { type: "folder", id: folderId },
					to: heir,
					idempotencyKey: "direct-transfer",
				},
				"direct-transfer",
			);
			expect(await owners(folderId)).toEqual([{ subject_id: "owner" }]);
			expect(await members(folderId, target.id)).toEqual([]);
			const transferId = ownerIds("transfer");
			expect(
				await ownerGovernance.request({
					kind: "transferOwnership",
					requestId: transferId,
					resource: ref,
					target: heir,
					formerOwner: { mode: "none" },
					prior: {
						kind: "ownership",
						owner: user("owner"),
						ownershipRevision: await revision(folderId),
					},
				}),
			).toEqual({ status: "PENDING" });
			expect(await consent(transferId)).toEqual([
				{ request_id: transferId, invalidation_reason: null },
			]);
			expect(await requestRows(transferId)).toEqual([
				{ request_id: transferId, requester_id: "owner" },
			]);
			expect(await aliceGovernance.approve(transferId)).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(transferId)).toEqual({ status: "APPLIED" });
			expect(await owners(folderId)).toEqual([{ subject_id: heir.id }]);
			const transferKey = await storedKey(transferId);
			expect(await receipts(transferKey)).toEqual([{ kind: "receipt" }]);
			const transferAudit = await audits(transferKey);
			expect(transferAudit).toHaveLength(1);
			expect(await consent(transferId)).toEqual([
				{ request_id: transferId, invalidation_reason: null },
			]);
			expect(await ownerGovernance.apply(transferId)).toEqual({ status: "APPLIED" });
			expect(await receipts(transferKey)).toEqual([{ kind: "receipt" }]);
			expect(await audits(transferKey)).toEqual(transferAudit);
			expect(await owners(folderId)).toEqual([{ subject_id: heir.id }]);

			// Plain createSharing never receives the compiled versioned runtime.
			const plainGoverned = Object.fromEntries(TYPES.map((type) => [type, govern(type)])) as Record<
				HierarchyType,
				ReturnType<typeof govern>
			>;
			const plainSharing = createSharing({
				definition: defineSharing({
					policy,
					resources: resourcesFor(plainGoverned) as never,
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				governance: plainGoverned.folder.attachment,
			});
			const plainOwnerTenant = plainSharing.forTenant({ tenantId, actor: user("owner") });
			const plainOwner = plainOwnerTenant.governance;
			if (!plainOwner) throw new Error("plain governance was not attached");
			const plainRef = await resourceRef(plainFolderId);
			const plainId = ownerIds("plain");
			expect(await members(plainFolderId, target.id)).toEqual([]);
			expect(await owners(plainFolderId)).toEqual([{ subject_id: "owner" }]);
			expect(
				await ownerGovernance.request({
					kind: "grantRole",
					requestId: plainId,
					resource: plainRef,
					target,
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await requestRows(plainId)).toEqual([{ request_id: plainId, requester_id: "owner" }]);
			expect(await aliceGovernance.approve(plainId)).toEqual({ status: "PENDING" });
			expect(await plainOwner.apply(plainId)).toEqual({ status: "UNAVAILABLE" });
			expect(await requestRows(plainId)).toEqual([{ request_id: plainId, requester_id: "owner" }]);
			expect(await requestStatus(plainId)).toEqual([{ status: "open" }]);
			const plainKey = await storedKey(plainId);
			expect(await receipts(plainKey)).toEqual([]);
			expect(await audits(plainKey)).toEqual([]);
			expect(await members(plainFolderId, target.id)).toEqual([]);
			expect(await owners(plainFolderId)).toEqual([{ subject_id: "owner" }]);
			expect(await members(folderId, target.id)).toEqual([]);
			expect(await owners(folderId)).toEqual([{ subject_id: heir.id }]);
		} finally {
			await fx.close();
		}
	},
);

type EnrolledSqlStatement = {
	text: string;
	values: unknown[];
	client?: number;
};

function enrolledSqlText(sql: string): string {
	return sql.replace(/\s+/g, " ").trim().toLowerCase();
}

function enrolledSqlMentions(sql: string, relation: string): boolean {
	const text = enrolledSqlText(sql);
	const needle = relation.toLowerCase();
	let from = 0;
	while (from < text.length) {
		const index = text.indexOf(needle, from);
		if (index < 0) return false;
		const before = index === 0 ? "" : text.charAt(index - 1);
		const after = text.charAt(index + needle.length);
		const boundary = (char: string) => char === "" || !/[a-z0-9_]/.test(char);
		if (boundary(before) && boundary(after)) return true;
		from = index + needle.length;
	}
	return false;
}

function enrolledSqlSelect(sql: string): boolean {
	return enrolledSqlText(sql).startsWith("select");
}

function enrolledSqlBound(sql: string, values: readonly unknown[], column: string): unknown {
	const match = new RegExp(`(?:^|[^a-z0-9_])"?${column}"?\\s*=\\s*\\$(\\d+)`, "i").exec(
		enrolledSqlText(sql),
	);
	const index = match?.[1];
	if (!index) return undefined;
	return values[Number(index) - 1];
}

function enrolledThresholdFenceEvidence(
	statements: readonly EnrolledSqlStatement[],
	idempotencyRelation: string,
	tenantId: string,
	postgres: boolean,
): { idempotency: boolean; window: boolean; subjects: string[] } {
	const markerAt = statements.findIndex(
		(statement) =>
			enrolledSqlSelect(statement.text) && enrolledSqlMentions(statement.text, idempotencyRelation),
	);
	if (markerAt < 0) return { idempotency: false, window: false, subjects: [] };
	const client = statements[markerAt]?.client;
	const scoped =
		client === undefined
			? statements
			: statements.filter((statement) => statement.client === client);
	const marker = scoped.findIndex(
		(statement) =>
			enrolledSqlSelect(statement.text) && enrolledSqlMentions(statement.text, idempotencyRelation),
	);
	const seedWindow: EnrolledSqlStatement[] = [];
	for (let index = marker - 1; index >= 0; index -= 1) {
		const statement = scoped[index];
		if (
			!statement ||
			!enrolledSqlSelect(statement.text) ||
			!enrolledSqlMentions(statement.text, "identity_projection")
		)
			break;
		seedWindow.push(statement);
	}
	seedWindow.reverse();
	const subjects: string[] = [];
	const seen = new Set<string>();
	for (const statement of seedWindow) {
		const values = statement.values ?? [];
		const locked = postgres
			? enrolledSqlText(statement.text).includes("for update") ||
				enrolledSqlText(statement.text).includes("for share")
			: values.length === 3;
		if (!locked) continue;
		const tenant = postgres ? enrolledSqlBound(statement.text, values, "tenant_id") : values[0];
		const type = postgres ? enrolledSqlBound(statement.text, values, "subject_type") : values[1];
		const id = postgres ? enrolledSqlBound(statement.text, values, "id") : values[2];
		const subject =
			tenant === tenantId && type === "user" && typeof id === "string" && id.length > 0 ? id : "\0";
		if (seen.has(subject)) continue;
		seen.add(subject);
		subjects.push(subject);
	}
	subjects.sort();
	return { idempotency: true, window: seedWindow.length > 0, subjects };
}

postgresTest(
	"delegated subtree composition uses current tenant-wide database evidence and rechecks the moved target",
	async () => {
		const fx = await setup();
		try {
			const authority = postgresHierarchyAuthorityOf(fx.facadeFor(fx.sharing));
			if (!authority) throw new Error("Missing hierarchy authority");
			const move = (
				subject: string,
				delegate: string,
				parent: string,
				fault?: "incomplete" | "stale",
			) =>
				withSerializableRetry(fx.executor, async (tx) => {
					const backend = authority.backendFor(tx);
					let effected = false;
					let sourceState: Awaited<ReturnType<typeof backend.readDecisionState>>;
					const readAfter: string[] = [];
					const result = await runHierarchyCommand(
						{
							...backend,
							async readActorRows(input) {
								const rows = await backend.readActorRows(input);
								return fault === "incomplete" && input.actor.id === delegate
									? { ...rows, complete: false }
									: rows;
							},
							async readDecisionState(...args) {
								if (effected) readAfter.push(args[2].id);
								if (fault === "stale" && args[1].type === "document" && args[2].id === delegate) {
									if (effected) return sourceState;
									sourceState = await backend.readDecisionState(...args);
									return sourceState;
								}
								return backend.readDecisionState(...args);
							},
						},
						{
							tenantId: TENANT,
							actor: user(subject),
							command: {
								kind: "move",
								target: ref("document", "d1"),
								parent: ref("folder", parent),
							},
							configuration: authority.configuration,
							configurationGeneration: authority.configurationGeneration,
							authorityEpoch: authority.authorityEpoch,
							families: authority.families,
							beginDelegation: async () => ({
								targetPermission: "document:manage",
								delegates: [user(delegate)],
								async lockChain({ evaluatedAt }) {
									return { chainExpiresAt: Date.parse(evaluatedAt) + 60000 };
								},
							}),
							async effects() {
								effected = true;
							},
						},
					);
					return { result, readAfter };
				});
			const before = await fx.snapshot();
			for (const [subject, delegate, parent] of [
				["alice", "carol", "f2"],
				["bob", "alice", "f2"],
				["alice", "bob", "f3"],
			] as const) {
				await expect(move(subject, delegate, parent)).rejects.toMatchObject({
					result: { status: "denied" },
				});
				expect(await fx.snapshot()).toEqual(before);
			}
			await expect(move("alice", "bob", "f2", "incomplete")).rejects.toMatchObject({
				reason: "evidence_incomplete",
			});
			expect(await fx.snapshot()).toEqual(before);
			await expect(move("alice", "bob", "f2", "stale")).rejects.toMatchObject({
				reason: "corrupt",
			});
			expect(await fx.snapshot()).toEqual(before);
			expect(await move("alice", "bob", "f2")).toMatchObject({
				result: { status: "applied" },
				readAfter: ["bob", "alice"],
			});
		} finally {
			await fx.close();
		}
	},
	60000,
);
