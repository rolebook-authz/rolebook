/**
 * The HELD SQLite hierarchy command facade (`hierarchy-command-api-v3.md`), parity with the
 * PostgreSQL suite on bun:sqlite and libSQL files: create / delete / move as the enrolled lifecycle
 * entries, the closed action matrix, the bootstrap authority, the actor-bound replay, rollback of
 * every non-applied outcome, the DS move proof, registry family equality, the lease-clock seal and
 * the protocol-1 floor on commands AND reads.
 *
 * TEST SETUP NOTE: initial resources are initialized flat and linked through the internal store
 * fixture API before the commands run (that store API is never a public command).
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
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
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createSqliteHierarchyCommands,
	sqliteHierarchyAuthorityOf,
} from "../src/hierarchy-commands.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { createSqliteHierarchyStore, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	withImmediateRetry,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	createSqliteLocalIdentityProjection,
	sqliteLocalProjectionIssuer,
} from "../src/local-identity-projection.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";
import { createSqlitePolicyFence } from "../src/policy-store.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { hierarchyFamily } from "./support.js";

const refusal = (promise: Promise<unknown>) =>
	promise.then(
		(value) => ({ resolved: value }),
		(error: unknown) => error,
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
const TENANT = "t1";
const EPOCH = "epoch-1";
const tables = hierarchyControlTables();
const user = (id: string) => ({ type: "user", id });
const ref = (type: string, id: string) => ({ type, id });
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const TYPES = ["workspace", "folder", "document", "extra"] as const;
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
		folder_reader: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_restricted: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "deny", permission: "document:read" },
			],
		},
		// Reaches documents AND carries a deny for one reaching permission.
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
/** The G1 graph (stale once a C0-3 test activates G2). */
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

type Assignment = readonly [
	role: string,
	type: string,
	id: string,
	appliesTo: "self" | "descendants",
];
const admin: readonly Assignment[] = [
	["tenant_operator", "tenant_admin", "admin", "self"],
	["space_admin", "workspace", "w1", "self"],
	["space_admin", "workspace", "w1", "descendants"],
	["space_admin", "workspace", "w2", "self"],
	["space_admin", "workspace", "w2", "descendants"],
];

const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("remote directory unavailable");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function open(driver: "bun" | "libsql" | "worker", path: string) {
	if (driver === "worker") {
		// The public default worker host (checked immediate transactions on its own connections).
		const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
		return { executor, close: async () => executor.close() };
	}
	if (driver === "bun") {
		// Fault injection: tests trace the executor's statements (traceBun) through a handle they
		// keep (see retained-handle.mjs).
		const database = new Database(path);
		database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
		const executor = createBunSqliteExecutor(() => retainedHandleForFaultInjection(database));
		return { executor, database, close: () => executor.close() };
	}
	const client = createClient({ url: `file:${path}` });
	// The executor owns the client from here on; nothing else uses it.
	const libsql = createLibsqlExecutor(() => client);
	return { executor: libsql, close: () => libsql.close() };
}

/**
 * `activePolicy` (C0-3): the policy published, enrolled, activated and used by the default facade
 * (default: `policy`). A stale facade is built explicitly with `facadeFor(..., { policy })`.
 */
async function setup(
	driver: "bun" | "libsql" | "worker",
	options: { readonly activePolicy?: typeof policy } = {},
) {
	const active = options.activePolicy ?? policy;
	const activeGraph = hierarchyTypeGraph(active.resources);
	const directory = mkdtempSync(join(tmpdir(), "rolebook-hier-commands-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
	for (const type of TYPES) {
		const family = hierarchyFamily(type);
		db.run(family.schema);
		for (const migration of createResourceSharingMigrations(family.descriptor))
			db.run(migration.sql);
	}
	db.run(`CREATE TABLE tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`);
	db.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	const connection = open(driver, path);
	const executor: ParameterizedSqliteExecutor = connection.executor;
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const store = createSqlitePolicyStore({ executor });
	// The profile's ONE first-party bootstrap integrity provider (supplement §1).
	const bootstrapProvider = createSqliteBootstrapIntegrity({
		controlPrefix: tables.prefix,
		policyStore: { tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	});
	expect(await publish(store, active)).toMatchObject({ status: "activated", generation: "1" });
	const setIdentity = (
		id: string,
		assignments: readonly Assignment[],
		extra: { eligible?: boolean; expiresAt?: number | null } = {},
	) =>
		db.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, ?, 1, ?, '[]', '{}', ?)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET eligible = excluded.eligible,
  revision = identity_projection.revision + 1, assignments = excluded.assignments, expires_at = excluded.expires_at`,
			[
				TENANT,
				id,
				extra.eligible === false ? 0 : 1,
				JSON.stringify(
					assignments.map(([role, type, scopeId, appliesTo]) => ({
						subject: user(id),
						role,
						scope: { resource: ref(type, scopeId), appliesTo },
					})),
				),
				extra.expiresAt ?? null,
			],
		);
	setIdentity("owner", []);
	setIdentity("alice", admin);
	setIdentity("bob", []);
	setIdentity("carol", [...admin, ["doc_blocker", "workspace", "w1", "descendants"]]);
	setIdentity("dave", [...admin, ["tenant_blocked", "tenant_admin", "admin", "self"]]);
	setIdentity("frank", admin.slice(1));
	setIdentity("erin", admin, { eligible: false });
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const bound = bindHierarchyCommandConfiguration(
		active,
		Object.fromEntries(TYPES.map((type) => [type, sharingConfig(type, {})])) as never,
		commandMap as never,
	);
	const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
	const adapters = Object.fromEntries(
		TYPES.map((type) => {
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: hierarchyFamily(type).descriptor,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				fencePolicy: createSqlitePolicyFence(),
			});
			configureSqliteAdapterHierarchyReads(adapter, {
				authorityEpoch: EPOCH,
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap: bootstrapProvider,
			});
			return [type, adapter];
		}),
	) as Record<(typeof TYPES)[number], ReturnType<typeof createSqliteSharingAdapter>>;
	const resources = Object.fromEntries(
		TYPES.map((type) => [type, sharingConfig(type, adapters[type])]),
	);
	const sharingFor = (definitionResources: typeof resources) =>
		createVersionedSharing({
			definition: defineSharing({ policy: active, resources: definitionResources as never }),
			identity: remote,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			policyStore: store,
		});
	const sharing = await sharingFor(resources);
	for (const [type, id, owner] of [
		["workspace", "w1", "owner"],
		["workspace", "w2", "owner"],
		["folder", "f1", "bob"],
		["folder", "f2", "owner"],
		["folder", "f3", "owner"],
		["document", "d1", "owner"],
	] as const) {
		db.run(
			`INSERT INTO ${type} (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
			[TENANT, id],
		);
		expect(
			await adapters[type].initializeResource({
				tenantId: TENANT,
				resourceId: id,
				owner: user(owner),
				actor: user(owner),
				occurredAt: new Date(),
			}),
		).toBe("applied");
	}
	db.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[TENANT],
	);
	const hierarchy = createSqliteHierarchyStore({
		resources: TYPES.map((t) => hierarchyFamily(t).descriptor),
		executor,
		policyStore: { tablePrefix: "rolebook" },
		bootstrap: bootstrapProvider,
	});
	await hierarchy.enroll(activeGraph, {
		tenantId: TENANT,
		authorityEpoch: EPOCH,
		configurationGeneration: generation,
		policyGeneration: "1",
		tenantRolesRevision: "0",
		enrolledTypes: ["document", "folder", "workspace"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	});
	const activation = {
		tenantId: TENANT,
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
		relations: TYPES.map((type) => ({ resourceType: type, sharingTablePrefix: type })),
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
			ref("document", "d1"),
			activeGraph.parentOf("document") === "workspace"
				? ref("workspace", "w1")
				: ref("folder", "f1"),
		],
	] as const)
		// A seed edge the ACTIVE policy does not declare is skipped (C0-3 G2 re-parents documents).
		if (parent === null || activeGraph.parentOf(target.type) === parent.type)
			expect(
				await hierarchy.structure(activeGraph, TENANT, buildingState, {
					kind: "create",
					target,
					parent,
				}),
			).toMatchObject({ status: "applied" });
	expect(await hierarchy.activate(activation as never)).toMatchObject({ status: "activated" });
	const facadeFor = (instance: typeof sharing, overrides: Record<string, unknown> = {}) =>
		createSqliteHierarchyCommands({
			sharing: instance,
			policy: active,
			commands: commandMap as never,
			bootstrap: bootstrapProvider,
			authorityEpoch: EPOCH,
			configurationGeneration: generation,
			...overrides,
		} as never);
	const commands = facadeFor(sharing);
	const as = (id: string) => commands.forTenant({ tenantId: TENANT, actor: user(id) });
	const revisionOf = (type: string, id: string) =>
		db
			.query(
				`SELECT version, CAST(rolebook_sharing_revision AS TEXT) AS revision FROM ${type} WHERE workspace_id = ? AND id = ?`,
			)
			.get(TENANT, id) as { version: string; revision: string } | null;
	const snapshot = () => ({
		h: db.query(`SELECT * FROM main."${tables.hierarchyTenant}"`).all(),
		links: db
			.query(`SELECT * FROM main."${tables.link}" ORDER BY resource_type, resource_id`)
			.all(),
		p: db.query(`SELECT * FROM main."${tables.principalGeneration}" ORDER BY 1, 2, 3`).all(),
		rows: TYPES.map((type) => db.query(`SELECT id, version FROM ${type} ORDER BY id`).all()),
		owners: TYPES.map((type) =>
			db
				.query(
					`SELECT resource_id, subject_id, incarnation_id FROM ${type}_rolebook_owner ORDER BY 1`,
				)
				.all(),
		),
	});
	const insertRow = (type: string, id: string) => async (tx: ParameterizedSqliteExecutor) => {
		await tx.query(
			`INSERT INTO ${type} (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
			[TENANT, id],
		);
		return "applied" as const;
	};
	const deleteRow = (type: string, id: string) => async (tx: ParameterizedSqliteExecutor) => {
		await tx.query(`DELETE FROM ${type} WHERE workspace_id = ? AND id = ?`, [TENANT, id]);
		return "applied" as const;
	};
	return {
		db,
		store,
		hierarchy,
		activeGraph,
		sharing,
		sharingFor,
		resources,
		facadeFor,
		as,
		setIdentity,
		revisionOf,
		snapshot,
		insertRow,
		deleteRow,
		executor,
		projection,
		generation,
		path,
		bootstrapProvider,
		/** bun driver only: the executor's own Database (statement tracing). */
		driverDatabase: (connection as { database?: Database }).database,
		async close() {
			await connection.close();
			db.close();
		},
	};
}

describe.each(["bun", "libsql", "worker"] as const)(
	"hierarchy commands on SQLite (%s)",
	(driver) => {
		const run = (name: string, work: (fx: Awaited<ReturnType<typeof setup>>) => Promise<void>) =>
			test(
				name,
				async () => {
					const fx = await setup(driver);
					try {
						await work(fx);
					} finally {
						await fx.close();
					}
				},
				60_000,
			);

		run(
			"create / move / delete apply; replay is actor-bound; a deleted key is a new incarnation",
			async (fx) => {
				expect(
					await fx.as("alice").create({
						resource: ref("document", "d2"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "d2"),
					}),
				).toMatchObject({ status: "applied" });
				const owner = fx.db
					.query(
						`SELECT subject_id, incarnation_id FROM document_rolebook_owner WHERE resource_id = 'd2'`,
					)
					.get() as { subject_id: string; incarnation_id: string };
				expect(owner.subject_id).toBe("alice");
				for (const parent of ["f2", "f3"]) {
					const d1 = fx.revisionOf("document", "d1");
					expect(
						await fx.as("alice").move({
							resource: ref("document", "d1"),
							parent: ref("folder", parent),
							expectedResourceVersion: d1?.version ?? "",
							expectedSharingRevision: d1?.revision ?? "",
						}),
					).toMatchObject({ status: "applied" });
				}
				expect(
					await fx.as("alice").create({
						resource: ref("workspace", "w3"),
						parent: null,
						occurredAt: new Date(),
						createResource: fx.insertRow("workspace", "w3"),
					}),
				).toMatchObject({ status: "applied" });
				const d2 = fx.revisionOf("document", "d2");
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
				const before = fx.snapshot();
				expect(await fx.as("alice").delete(remove)).toEqual({ status: "already_applied" });
				expect(await fx.as("frank").delete(remove)).toEqual({ status: "denied" });
				expect(await fx.as("alice").delete({ ...remove, idempotencyFingerprint: "fp-x" })).toEqual({
					status: "denied",
				});
				expect(fx.snapshot()).toEqual(before);
				expect(
					await fx.as("alice").create({
						resource: ref("document", "d2"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "d2"),
					}),
				).toMatchObject({ status: "applied" });
				const again = fx.db
					.query(`SELECT incarnation_id FROM document_rolebook_owner WHERE resource_id = 'd2'`)
					.get() as { incarnation_id: string };
				expect(again.incarnation_id).not.toBe(owner.incarnation_id);
			},
		);

		run("denials, refusals, conflicts and callback faults roll everything back", async (fx) => {
			const before = fx.snapshot();
			const createUnder = (actor: string, id: string, parent: string | null, type = "document") =>
				fx.as(actor).create({
					resource: ref(type, id),
					parent:
						parent === null ? null : ref(type === "workspace" ? "workspace" : "folder", parent),
					occurredAt: new Date(),
					createResource: fx.insertRow(type, id),
				});
			expect(await createUnder("bob", "dx", "f1")).toEqual({ status: "denied" });
			for (const actor of ["frank", "dave"])
				expect(await createUnder(actor, "wx", null, "workspace")).toEqual({ status: "denied" });
			expect(await createUnder("erin", "dx", "f1")).toEqual({ status: "denied" });
			expect(await refusal(createUnder("nobody", "dx", "f1"))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
			expect(await createUnder("alice", "dx", "nope")).toEqual({ status: "denied" });
			expect(await createUnder("alice", "d1", "f2")).toEqual({
				status: "refused",
				refusal: "hierarchy_exists",
			});
			expect(await createUnder("bob", "d1", "f2")).toEqual({ status: "denied" });
			const f1 = fx.revisionOf("folder", "f1");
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
			const d1 = fx.revisionOf("document", "d1");
			const move = (actor: string, parent: string, version = d1?.version ?? "") =>
				fx.as(actor).move({
					resource: ref("document", "d1"),
					parent: ref("folder", parent),
					expectedResourceVersion: version,
					expectedSharingRevision: d1?.revision ?? "",
				});
			expect(await move("alice", "f2", "stale")).toEqual({ status: "conflict" });
			expect(await move("bob", "f2", "stale")).toEqual({ status: "denied" });
			expect(await move("alice", "f1")).toEqual({ status: "refused", refusal: "hierarchy_exists" });
			expect(await move("carol", "f2")).toEqual({ status: "denied" });
			expect(await move("frank", "f3")).toEqual({ status: "denied" });
			expect(
				await refusal(
					fx.as("alice").create({
						resource: ref("document", "dy"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: async (tx) => {
							await fx.insertRow("document", "dy")(tx);
							await tx.query(
								`INSERT INTO document_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES (?, 'dy', 'user', 'bob', 'viewer', 0, 'user', 'alice')`,
								[TENANT],
							);
							return "applied";
						},
					}),
				),
			).toMatchObject({ message: expect.stringContaining("wrote Sharing state") });
			expect(
				await refusal(
					fx.as("alice").create({
						resource: ref("document", "dy"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: async () => "skipped" as never,
					}),
				),
			).toMatchObject({ message: expect.stringContaining("did not report an applied insert") });
			expect(fx.snapshot()).toEqual(before);
		});

		run(
			"tenant-level unavailability outranks existence (registry, overflow, bootstrap, floor, policy)",
			async (fx) => {
				const d1 = fx.revisionOf("document", "d1");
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
				const before = fx.snapshot();
				const partial = await fx.sharingFor(
					Object.fromEntries(Object.entries(fx.resources).filter(([type]) => type !== "extra")),
				);
				const omitted = fx.facadeFor(partial).forTenant({ tenantId: TENANT, actor: user("alice") });
				for (const target of ["d1", "missing"])
					expect(
						await refusal(
							omitted.move({
								resource: ref("document", target),
								parent: ref("folder", "f2"),
								expectedResourceVersion: d1?.version ?? "",
								expectedSharingRevision: d1?.revision ?? "",
							}),
						),
					).toMatchObject({ code: "DELEGATION_UNAVAILABLE", reason: "evidence_incomplete" });
				fx.setIdentity("grace", [
					...admin,
					...Array.from(
						{ length: 252 },
						(_, index) => ["workspace_viewer", "workspace", `v${index}`, "self"] as const,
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
				fx.db.run(`UPDATE tenant_admin SET incarnation = '2'`);
				await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" }, "erin");
				fx.db.run(`DELETE FROM tenant_admin`);
				await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				fx.db.run(
					`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v2', '1')`,
					[TENANT],
				);
				expect(fx.db.query(`SELECT state FROM main."${tables.admission}"`).get()).toMatchObject({
					state: "active",
				});
				fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 2`);
				await expectAll({ code: "HIERARCHY_UNAVAILABLE", reason: "protocol_floor" });
				expect(
					await refusal(
						fx.sharing
							.forTenant({ tenantId: TENANT, actor: user("alice") })
							.authorize({ resource: ref("document", "d1"), action: "read" }),
					),
				).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "protocol_floor" });
				fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 1`);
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
				expect(fx.snapshot()).toEqual(before);
			},
		);

		run(
			"concurrent same-key creates: exactly one applies, the other is a structural refusal",
			async (fx) => {
				const create = () =>
					fx.as("alice").create({
						resource: ref("document", "race"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "race"),
					});
				const results = await Promise.all([create(), create()].map(refusal));
				const statuses = results.map(
					(result) => (result as { resolved?: { status: string } }).resolved?.status,
				);
				expect(statuses.sort()).toEqual(["applied", "refused"]);
				expect(
					fx.db
						.query(`SELECT COUNT(*) AS n FROM document_rolebook_owner WHERE resource_id = 'race'`)
						.get(),
				).toEqual({
					n: 1,
				});
			},
		);

		run(
			"protocol-1 issuer: wrapped resolvers and lookalike fences refuse; foreign facts refuse",
			async (fx) => {
				const before = fx.snapshot();
				const sharingWith = (configuration: Record<string, unknown>) => {
					const resources = Object.fromEntries(
						TYPES.map((type) => {
							const adapter = createSqliteSharingAdapter({
								executor: fx.executor,
								resource: hierarchyFamily(type).descriptor,
								lockEligibleSubjects: fx.projection.lockEligibleSubjects,
								fencePolicy: createSqlitePolicyFence(),
							});
							configureSqliteAdapterHierarchyReads(adapter, {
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
				const lookalike = await sharingWith({
					identity: fx.projection.identity,
					fences: {
						lockEligibleSubjects: (input: never) => fx.projection.lockEligibleSubjects(input),
						revalidateAuthorizationFacts: (input: never) =>
							fx.projection.revalidateAuthorizationFacts(input),
					},
				});
				expect(() => fx.facadeFor(lookalike)).toThrow("issuer's own fences");
				expect(fx.facadeFor(await sharingWith({ identity: fx.projection.identity }))).toBeDefined();
				const other = createSqliteLocalIdentityProjection({ table: "identity_projection" });
				expect(sqliteLocalProjectionIssuer(other.identity)).not.toBe(
					sqliteLocalProjectionIssuer(fx.projection.identity),
				);
				const issuer = sqliteLocalProjectionIssuer(fx.projection.identity);
				if (!issuer) throw new Error("issuer");
				const evaluatedAt = new Date().toISOString();
				const local = await withImmediateRetry(fx.executor, async (tx) =>
					captureLocalIdentity(
						await fx.projection.identity.resolveQueryPrincipalInTransaction({
							executor: tx,
							tenantId: TENANT,
							subject: user("alice"),
							evaluatedAt,
						}),
						TENANT,
						user("alice"),
						evaluatedAt,
					),
				);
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
				expect(fx.snapshot()).toEqual(before);
			},
		);

		run(
			"concurrent cross and opposing moves: serial outcomes, consistent heights, one H step each",
			async (fx) => {
				const hRevision = () =>
					Number(
						(
							fx.db
								.query(`SELECT CAST(revision AS TEXT) AS r FROM main."${tables.hierarchyTenant}"`)
								.get() as {
								r: string;
							}
						).r,
					);
				const move = (type: string, id: string, parent: [string, string]) => {
					const current = fx.revisionOf(type, id);
					const input = {
						resource: ref(type, id),
						parent: ref(parent[0], parent[1]),
						expectedResourceVersion: current?.version ?? "",
						expectedSharingRevision: current?.revision ?? "",
					};
					return { type, id, attempt: () => fx.as("alice").move(input) };
				};
				const status = (value: unknown) =>
					(value as { resolved?: { status: string } }).resolved?.status ??
					(value as { reason?: string }).reason;
				const acceptedSerial = async (
					attempts: readonly ReturnType<typeof move>[],
				): Promise<Array<string | undefined>> => {
					const raced = await Promise.all(attempts.map((item) => refusal(item.attempt())));
					const outcomes: Array<string | undefined> = [];
					for (const [index, item] of attempts.entries()) {
						let value: unknown = raced[index];
						let followUps = 0;
						while (status(value) === "serialization_conflict" && followUps < attempts.length) {
							const seenRevision = fx.revisionOf(item.type, item.id)?.revision ?? "";
							const seenH = hRevision();
							value = await refusal(item.attempt());
							followUps += 1;
							if (
								status(value) === "serialization_conflict" &&
								hRevision() === seenH &&
								(fx.revisionOf(item.type, item.id)?.revision ?? "") === seenRevision
							)
								break;
						}
						outcomes.push(status(value));
					}
					return outcomes;
				};
				const start = hRevision();
				const outcomes = [
					...(await acceptedSerial([
						move("folder", "f1", ["workspace", "w2"]),
						move("folder", "f3", ["workspace", "w1"]),
					])),
					...(await acceptedSerial([
						move("document", "d1", ["folder", "f2"]),
						move("document", "d1", ["folder", "f3"]),
					])),
				];
				for (const outcome of outcomes)
					expect(["applied", "conflict"]).toContain(outcome as string);
				const applied = outcomes.filter((outcome) => outcome === "applied").length;
				expect(applied).toBeGreaterThanOrEqual(2);
				expect(hRevision()).toBe(start + applied);
				const links = fx.db
					.query(
						`SELECT resource_type, resource_id, parent_type, parent_id, subtree_height FROM main."${tables.link}"`,
					)
					.all() as {
					resource_type: string;
					resource_id: string;
					parent_type: string | null;
					parent_id: string | null;
					subtree_height: number;
				}[];
				for (const row of links) {
					const children = links.filter(
						(child) =>
							child.parent_type === row.resource_type && child.parent_id === row.resource_id,
					);
					expect(row.subtree_height).toBe(
						children.length === 0
							? 0
							: 1 + Math.max(...children.map((child) => child.subtree_height)),
					);
				}
			},
		);

		run(
			"policy publication racing a command waits for its commit; afterwards commands refuse",
			async (fx) => {
				const second = open(driver, fx.path);
				try {
					const publisher = createSqlitePolicyStore({
						executor: second.executor,
						busyRetry: { attempts: 100, backoffMs: () => 50 },
					});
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
					let published = false;
					const publication = publish(
						publisher,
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
					).then((result) => {
						published = true;
						return result;
					});
					await Bun.sleep(300);
					expect(published).toBe(false);
					release();
					expect(await command).toMatchObject({ resolved: { status: "applied" } });
					expect(await publication).toMatchObject({ status: "activated" });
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
					await second.close();
				}
			},
		);

		run(
			"command map / members remaps change the receipt; bootstrap with Sharing refused",
			async (fx) => {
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
				expect(() =>
					bindHierarchyCommandConfiguration(
						policy,
						{ tenant_admin: sharingConfig("tenant_admin", {}) } as never,
						commandMap as never,
					),
				).toThrow("no Sharing configuration");
			},
		);

		run(
			"expiry during the command rolls it back: identity at the commit fence, DS rows at the seal",
			async (fx) => {
				const before = fx.snapshot();
				// The relied identity expires while the callback runs: SQLite's projection fence judges
				// eligibility at the statement clock, so the repeated commit fence refuses first.
				fx.setIdentity("alice", admin, { expiresAt: Date.now() + 400 });
				const outcome = await refusal(
					fx.as("alice").create({
						resource: ref("document", "late"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: async (tx) => {
							await Bun.sleep(800);
							return fx.insertRow("document", "late")(tx);
						},
					}),
				);
				expect(outcome).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "identity_unavailable",
				});
				expect(fx.snapshot()).toEqual(before);
				// A relied DS membership row expires while the move callback runs: the lease-clock seal.
				fx.setIdentity("alice", admin);
				fx.db.run(
					`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, 'f2', 'user', 'alice', 'viewer', 0, 'user', 'owner', ?)`,
					[TENANT, Date.now() + 400],
				);
				const sealed = fx.snapshot();
				const d1 = fx.revisionOf("document", "d1");
				expect(
					await refusal(
						fx.as("alice").move({
							resource: ref("document", "d1"),
							parent: ref("folder", "f2"),
							expectedResourceVersion: d1?.version ?? "",
							expectedSharingRevision: d1?.revision ?? "",
							moveResource: async () => {
								await Bun.sleep(800);
								return "applied";
							},
						}),
					),
				).toMatchObject({ name: "ConsistencyUnavailableError" });
				expect(fx.snapshot()).toEqual(sealed);
			},
		);
	},
);

describe.each(["bun", "libsql", "worker"] as const)(
	"hierarchy command review fixes on SQLite (%s)",
	(driver) => {
		const run = (name: string, work: (fx: Awaited<ReturnType<typeof setup>>) => Promise<void>) =>
			test(
				name,
				async () => {
					const fx = await setup(driver);
					try {
						await work(fx);
					} finally {
						await fx.close();
					}
				},
				60_000,
			);

		run(
			"move proof: a failed move proof is denied before a recorded conflict or refusal",
			async (fx) => {
				const before = fx.snapshot();
				const d1 = fx.revisionOf("document", "d1");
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
				expect(fx.snapshot()).toEqual(before);
			},
		);

		run(
			"callback postconditions: move/delete callback postconditions abort with no effect",
			async (fx) => {
				fx.db.run(
					`INSERT INTO document_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES (?, 'd1', 'user', 'bob', 'viewer', 0, 'user', 'owner')`,
					[TENANT],
				);
				const before = fx.snapshot();
				const d1 = fx.revisionOf("document", "d1");
				const move = (moveResource: (tx: ParameterizedSqliteExecutor) => Promise<"applied">) =>
					fx.as("alice").move({
						resource: ref("document", "d1"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
						moveResource,
					});
				const settle = (promise: Promise<unknown>) =>
					promise.then(
						() => "resolved",
						(error: unknown) => (error as Error).message,
					);
				expect(
					await settle(
						move(async (tx) => {
							await tx.query(
								"UPDATE document_rolebook_member SET role = 'viewer2' WHERE resource_id = 'd1'",
							);
							return "applied";
						}),
					),
				).toContain("changed the resource's Sharing identity");
				expect(
					await settle(
						move(async (tx) => {
							await tx.query(
								"UPDATE document_rolebook_owner SET created_by_id = 'mallory' WHERE resource_id = 'd1'",
							);
							return "applied";
						}),
					),
				).toContain("changed the resource's Sharing identity");
				expect(await settle(move(async () => "skipped" as never))).toContain(
					"did not report an applied update",
				);
				const remove = (deleteResource: (tx: ParameterizedSqliteExecutor) => Promise<"applied">) =>
					fx.as("alice").delete({
						resource: ref("document", "d1"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
						idempotencyKey: "del-b4",
						idempotencyFingerprint: "fp",
						occurredAt: new Date(),
						deleteResource,
					});
				expect(await settle(remove(async () => "applied"))).toContain("left the resource row live");
				expect(await settle(remove(async () => "skipped" as never))).toContain(
					"did not report a completed delete",
				);
				expect(fx.snapshot()).toEqual(before);
				expect(
					fx.db.query("SELECT role FROM document_rolebook_member WHERE resource_id = 'd1'").get(),
				).toEqual({ role: "viewer" });
			},
		);
	},
);

test("enrolled leave requires a direct grant and replays only for an eligible actor", async () => {
	const fx = await setup("bun");
	try {
		const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
		const folder = ref("folder", "f1");
		const document = ref("document", "d1");
		fx.setIdentity("gina", []);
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
		fx.setIdentity("gina", [], { eligible: false });
		expect(await as("gina").execute(leave)).toMatchObject({ code: "NOT_TENANT_MEMBER" });
		const history = await as("bob").auditHistory({ resource: folder, limit: 10 });
		if (!history.ok) throw new Error(history.code);
		expect(history.page.events.filter((event) => event.action === "member.left")).toMatchObject([
			{ actor: user("gina"), subject: user("gina") },
		]);
	} finally {
		await fx.close();
	}
}, 60_000);

describe.each(["bun", "libsql", "worker"] as const)("enrolled writers on SQLite (%s)", (driver) => {
	test("grant/renew/revoke, DS counterexamples, transfer refusal, invitations, IN-7 revisions", async () => {
		const fx = await setup(driver);
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			const state = () => ({
				members: fx.db
					.query(
						"SELECT resource_id, subject_id, role, expires_at FROM folder_rolebook_member ORDER BY 1, 2",
					)
					.all(),
				a: fx.db
					.query(
						`SELECT CAST(membership_revision AS TEXT) AS m, receipt_digest FROM main."${tables.admission}"`,
					)
					.all(),
				p: fx.db
					.query(
						`SELECT subject_id, CAST(generation AS TEXT) AS g FROM main."${tables.principalGeneration}" ORDER BY 1`,
					)
					.all(),
			});
			fx.setIdentity("gina", []);
			fx.setIdentity("hank", []);
			const receipt = (state().a[0] as { receipt_digest: string }).receipt_digest;
			expect(
				await as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "g1",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(state().a).toEqual([{ m: "1", receipt_digest: receipt }]);
			expect(state().p).toEqual(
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
			const reaching = (actor: string, folder: string, key: string) =>
				as(actor).execute({
					kind: "grantRole",
					resource: ref("folder", folder),
					subject: user("hank"),
					role: "reader",
					idempotencyKey: key,
				});
			const before = state();
			expect(await reaching("carol", "f2", "c1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(await reaching("bob", "f1", "b1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
			expect(state()).toEqual(before);
			expect(await reaching("frank", "f2", "f1")).toMatchObject({ ok: true });
			expect(
				await as("carol").execute({
					kind: "changeRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "reader",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: "r1",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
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
			expect(
				await as("owner").execute({
					kind: "revokeMember",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					idempotencyKey: "x3",
				}),
			).toMatchObject({ ok: true });
			expect(
				await as("owner").execute({
					kind: "transferOwnership",
					resource: ref("folder", "f2"),
					to: user("gina"),
					idempotencyKey: "t1",
				}),
			).toMatchObject({ ok: false, code: "INHERITED_SCOPE_UNSUPPORTED" });
			expect(state().a).toEqual([{ m: "4", receipt_digest: receipt }]);
			// Invitations: post-fence privacy, creator recheck, tenant outage first.
			const issued = await as("alice").execute({
				kind: "issueInvitation",
				resource: ref("folder", "f2"),
				recipient: { type: "subject", subject: user("gina") },
				role: "reader",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "i1",
			} as never);
			expect(issued).toMatchObject({ ok: true });
			const token = (issued as { invitation?: { token: string } }).invitation?.token ?? "";
			const accept = (actor: string, value: string, key: string) =>
				as(actor).execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token: value,
					idempotencyKey: key,
				});
			for (const [value, key] of [
				["not-a-token", "a1"],
				[`${token.split(".")[0]}.wrong-secret`, "a2"],
			] as const)
				expect(await accept("gina", value, key)).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
			expect(await accept("hank", token, "a3")).toMatchObject({
				ok: false,
				code: "INVITATION_RECIPIENT_MISMATCH",
			});
			fx.setIdentity("alice", []);
			expect(await accept("gina", token, "a4")).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			fx.setIdentity("alice", admin);
			fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 2`);
			// C0-1: the thrown typed `protocol_floor` escapes execute before any token outcome.
			await expectHierarchyRefusal(accept("gina", "not-a-token", "a5"), "protocol_floor");
			fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 1`);
			expect(await accept("gina", token, "a6")).toMatchObject({ ok: true, code: "APPLIED" });
			// Bootstrap removed: every writer is tenant-unavailable with no effect.
			const settled = state();
			fx.db.run("DELETE FROM tenant_admin");
			const regrant = () =>
				as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("hank"),
					role: "viewer",
					idempotencyKey: "g9",
				});
			// C0-1: thrown typed `corrupt` (bootstrap proof), with no effect.
			await expectHierarchyRefusal(regrant(), "corrupt");
			expect(state()).toEqual(settled);
			// Bootstrap restored: the same enrolled writer applies.
			fx.db.run(
				"INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
				[TENANT],
			);
			expect(await regrant()).toMatchObject({ ok: true, code: "APPLIED" });
			expect(state().members).toContainEqual(
				expect.objectContaining({ resource_id: "f1", subject_id: "hank", role: "viewer" }),
			);
		} finally {
			await fx.close();
		}
	}, 60_000);
});

describe.each(["bun", "libsql", "worker"] as const)(
	"enrolled writer EW1/EW2 on SQLite (%s)",
	(driver) => {
		test("EW2: stored email acceptance after actor/creator E/I; ordinary or uniform outcomes; no effects", async () => {
			const fx = await setup(driver);
			try {
				const tokens = createHmacInvitationTokens(invitationKey);
				const secret = "stored-email-secret-0123456789";
				const now = Date.now();
				fx.db.run(
					`INSERT INTO folder_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES (?, 'f2', 'mail1', 'x@example.com', 'viewer', ?, ?, ?, 'user', 'alice')`,
					[TENANT, tokens.digest(secret), now + 3_600_000, now],
				);
				fx.setIdentity("gina", []);
				const state = () => ({
					invitation: fx.db
						.query(
							"SELECT consumed_at FROM folder_rolebook_invitation WHERE invitation_id = 'mail1'",
						)
						.all(),
					a: fx.db.query(`SELECT membership_revision FROM main."${tables.admission}"`).all(),
					p: fx.db
						.query(`SELECT * FROM main."${tables.principalGeneration}" ORDER BY 1, 2, 3`)
						.all(),
				});
				const before = state();
				const accept = (actor: string, token: string, key: string) =>
					fx.sharing.forTenant({ tenantId: TENANT, actor: user(actor) }).execute({
						kind: "acceptInvitation",
						resource: ref("folder", "f2"),
						token,
						idempotencyKey: key,
					});
				for (const [token, key] of [
					[`mail1.${secret}`, "e1"],
					["mail1.wrong", "e2"],
				] as const)
					expect(await accept("gina", token, key)).toMatchObject({
						ok: false,
						code: "INVITATION_UNAVAILABLE",
					});
				expect(await accept("erin", `mail1.${secret}`, "e3")).toMatchObject({
					ok: false,
					code: "NOT_TENANT_MEMBER",
				});
				fx.db.run(
					`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'mallory', 1, 1, '[]', '{"x":1}', '{}', NULL)`,
					[TENANT],
				);
				// C0-1: thrown typed `identity_unavailable` (no effect, checked below).
				await expectHierarchyRefusal(
					accept("mallory", `mail1.${secret}`, "e4"),
					"identity_unavailable",
				);
				fx.setIdentity("alice", admin, { eligible: false });
				expect(await accept("gina", `mail1.${secret}`, "e5")).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
				expect(state()).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);
	},
);

/** Every SQL text the bun executor prepares on its own Database (real statements, incl. BEGIN). */
function traceBun(database: Database) {
	const statements: string[] = [];
	let hook: ((sql: string) => void) | undefined;
	const prepare = database.prepare.bind(database);
	(database as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
		statements.push(sql);
		hook?.(sql);
		return prepare(sql);
	};
	return {
		statements,
		set hook(value: typeof hook) {
			hook = value;
		},
	};
}

const rankOf = (sql: string): number | undefined => {
	const text = sql.toLowerCase();
	if (text.includes("_tenant_writer_barrier")) return 1;
	if (
		text.includes("_hierarchy_admission") &&
		text.includes("membership_revision = membership_revision + 1")
	)
		return 8;
	if (text.includes("_hierarchy_admission")) return 2;
	if (text.includes("_hierarchy_tenant")) return 3;
	if (text.includes("_principal_generation")) return 7;
	if (text.includes("identity_projection")) return 6;
	if (/rolebook_policy_|rolebook_tenant_role/.test(text)) return 5;
	if (/_rolebook_idempotency|_rolebook_audit/.test(text) && /^\s*insert/.test(text)) return 9;
	if (/^\s*(insert|update|delete)/.test(text) && /_rolebook_(member|owner|invitation)/.test(text))
		return 8;
	if (/tenant_admin|"main"\."folder"|from folder\b/.test(text)) return 4;
	return undefined;
};

describe("SQLite writer statement trace and write exclusion (bun)", () => {
	test("grant: BEGIN IMMEDIATE first; first touches B<A<H<R<G/T<E/I<P; writes P→effects→A→J", async () => {
		const fx = await setup("bun");
		try {
			fx.setIdentity("gina", []);
			const trace = traceBun(fx.driverDatabase as Database);
			expect(
				await fx.sharing.forTenant({ tenantId: TENANT, actor: user("alice") }).execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("gina"),
					role: "viewer",
					idempotencyKey: "trace-g",
				}),
			).toMatchObject({ ok: true });
			// The writer transaction is the one that ensures B (Sharing's earlier runtime load is its
			// own separate transaction and decides nothing for the writer).
			const barrier = trace.statements.findIndex((sql) => sql.includes("_tenant_writer_barrier"));
			let begin = barrier;
			while (begin > 0 && !/^BEGIN/i.test(trace.statements[begin] ?? "")) begin -= 1;
			expect(trace.statements[begin]).toMatch(/^BEGIN IMMEDIATE/i);
			const commit = trace.statements.indexOf("COMMIT", barrier);
			const inside = trace.statements.slice(begin + 1, commit);
			// T3: the working whitespace regex. Inside the writer transaction the ONLY write before H
			// validation is the B ensure; at least one write is OBSERVED after H by this same regex,
			// so the guard cannot pass vacuously.
			const WRITE = /^\s*(insert|update|delete)\b/i;
			const hAt = inside.findIndex(
				(sql) => sql.includes(tables.hierarchyTenant) && sql.includes("typeof(revision)"),
			);
			expect(hAt).toBeGreaterThan(0);
			const writesBeforeH = inside.slice(0, hAt + 1).filter((sql) => WRITE.test(sql));
			expect(writesBeforeH.length).toBeGreaterThan(0);
			for (const sql of writesBeforeH) expect(sql).toContain("_tenant_writer_barrier");
			expect(inside.slice(hAt + 1).filter((sql) => WRITE.test(sql)).length).toBeGreaterThan(0);
			const firsts: number[] = [];
			for (const sql of inside) {
				const rank = rankOf(sql);
				if (rank !== undefined && rank <= 7 && !firsts.includes(rank)) firsts.push(rank);
			}
			expect(firsts).toEqual([1, 2, 3, 4, 5, 6, 7]);
			const writes = inside
				.filter((sql) => /^\s*(insert|update|delete)/i.test(sql))
				.map((sql) => rankOf(sql))
				.filter((rank): rank is number => rank !== undefined && rank >= 7);
			expect(writes).toEqual([...writes].sort((a, b) => a - b));
			expect(new Set(writes)).toEqual(new Set([7, 8, 9]));
			// A failed acceptance: inside its immediate transaction, no write beyond the barrier ensure.
			trace.statements.length = 0;
			expect(
				await fx.sharing.forTenant({ tenantId: TENANT, actor: user("gina") }).execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token: "nope.secret",
					idempotencyKey: "trace-a",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			const failedWrites = trace.statements.filter(
				(sql) => /^\s*(insert|update|delete)/i.test(sql) && !sql.includes("_tenant_writer_barrier"),
			);
			expect(failedWrites).toEqual([]);
			expect(trace.statements.at(-1)).toBe("ROLLBACK");
		} finally {
			await fx.close();
		}
	}, 60_000);

	test("a projection update cannot interleave with the writer transaction (SQLITE_BUSY)", async () => {
		const fx = await setup("bun");
		try {
			fx.setIdentity("hank", []);
			const trace = traceBun(fx.driverDatabase as Database);
			const other = new Database(fx.path);
			other.exec("PRAGMA busy_timeout=0");
			let refused: unknown;
			trace.hook = (sql) => {
				if (refused !== undefined || !sql.includes("identity_projection")) return;
				try {
					other.run(
						"UPDATE identity_projection SET eligible = 0, revision = revision + 1 WHERE tenant_id = ? AND id = 'alice'",
						[TENANT],
					);
					refused = false;
				} catch (error) {
					refused = error;
				}
			};
			const result = await fx.sharing
				.forTenant({ tenantId: TENANT, actor: user("alice") })
				.execute({
					kind: "grantRole",
					resource: ref("folder", "f2"),
					subject: user("hank"),
					role: "viewer",
					idempotencyKey: "excl-1",
				});
			trace.hook = undefined;
			other.close();
			// The concurrent identity writer was excluded for the whole decision; the decision used
			// one consistent projection state (alice eligible) and applied.
			expect(String((refused as Error)?.message ?? refused)).toMatch(/locked|busy/i);
			expect(result).toMatchObject({ ok: true });
		} finally {
			await fx.close();
		}
	}, 60_000);
});

describe.each(["bun", "libsql", "worker"] as const)(
	"SQLite writer group closure / unknown role (%s)",
	(driver) => {
		test("a group-held deny forbids DS; group keys join P; unknown stored role ⇒ DELEGATION_UNAVAILABLE", async () => {
			const fx = await setup(driver);
			try {
				const withGroups = (id: string, team: string) => {
					fx.setIdentity(id, admin);
					fx.db.run(
						"UPDATE identity_projection SET groups = ?, revision = revision + 1 WHERE tenant_id = ? AND id = ?",
						[JSON.stringify([{ type: "team", id: team }]), TENANT, id],
					);
				};
				withGroups("gwen", "t-deny");
				withGroups("gus", "t-ok");
				fx.setIdentity("hank", []);
				fx.db.run(
					`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'f1', 'team', 't-deny', 'restricted', 0, 'user', 'owner')`,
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
				expect(await grant("gwen", "gw1")).toMatchObject({ ok: false, code: "FORBIDDEN" });
				expect(await grant("gus", "gu1")).toMatchObject({ ok: true });
				const p = fx.db
					.query(
						`SELECT subject_type, subject_id, CAST(generation AS TEXT) AS g FROM main."${tables.principalGeneration}" ORDER BY 1, 2`,
					)
					.all();
				expect(p).toEqual(
					expect.arrayContaining([
						{ subject_type: "team", subject_id: "t-ok", g: "1" },
						{ subject_type: "user", subject_id: "gus", g: "1" },
						{ subject_type: "user", subject_id: "hank", g: "1" },
					]),
				);
				expect((p as { subject_id: string }[]).some((row) => row.subject_id === "t-deny")).toBe(
					false,
				);
				// Unknown stored label in frank's evidence elsewhere in the tenant.
				fx.db.run(
					`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'f3', 'user', 'frank', 'mystery', 0, 'user', 'owner')`,
					[TENANT],
				);
				const before = fx.snapshot();
				expect(await grant("frank", "un1")).toMatchObject({
					ok: false,
					code: "DELEGATION_UNAVAILABLE",
				});
				expect(fx.snapshot()).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);
	},
);

describe.each(["bun", "libsql", "worker"] as const)("EW4 on SQLite (%s)", (driver) => {
	test("fresh self-transfer at a non-inheriting enrolled scope is J-only + sealed; real transfer unchanged", async () => {
		const fx = await setup(driver);
		try {
			const state = () => ({
				p: fx.db.query(`SELECT * FROM main."${tables.principalGeneration}" ORDER BY 1, 2, 3`).all(),
				a: fx.db
					.query(`SELECT CAST(membership_revision AS TEXT) AS m FROM main."${tables.admission}"`)
					.all(),
				owner: fx.db.query("SELECT subject_id, incarnation_id FROM document_rolebook_owner").all(),
				audit: fx.db.query("SELECT count(*) AS n FROM document_rolebook_audit").all(),
				// R3: the document family's member rows (non-empty below), compared in full.
				members: fx.db
					.query(
						"SELECT resource_id, subject_type, subject_id, role, expires_at, created_at FROM document_rolebook_member ORDER BY 1, 2, 3",
					)
					.all(),
			});
			// TEST SETUP (C1 direct SQL): a real live member row on d1.
			fx.db.run(
				"INSERT INTO document_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES (?, 'd1', 'user', 'hank', 'viewer', 0, 'user', 'owner')",
				[TENANT],
			);
			const keys = () =>
				(
					fx.db
						.query("SELECT idempotency_key FROM document_rolebook_idempotency ORDER BY 1")
						.all() as {
						idempotency_key: string;
					}[]
				).map((row) => row.idempotency_key);
			const transfer = (to: string, key: string) =>
				fx.sharing.forTenant({ tenantId: TENANT, actor: user("owner") }).execute({
					kind: "transferOwnership",
					resource: ref("document", "d1"),
					to: user(to),
					idempotencyKey: key,
				});
			const before = state();
			expect(before.members).toEqual([
				expect.objectContaining({ resource_id: "d1", subject_id: "hank", role: "viewer" }),
			]);
			expect(await transfer("owner", "self-1")).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(state()).toEqual(before);
			expect(keys()).toContain("self-1");
			const recorded = keys();
			expect(await transfer("owner", "self-1")).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(keys()).toEqual(recorded);
			expect(state()).toEqual(before);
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
			expect(keys()).toContain("self-hooked");
			// A replay answers from the key and runs no completion hook.
			calls.length = 0;
			expect(await hooked("self-hooked")).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
			expect(calls).not.toContain(expect.stringMatching(/^beforeCommit/));
			calls.length = 0;
			// Caught, not `expect(...).rejects`: that matcher would starve the worker driver's replies.
			const fault = await hooked("self-hooked-fault", true).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(fault).toBeInstanceOf(Error);
			expect((fault as Error).message).toBe("injected beforeCommit fault");
			expect(calls[0]).toBe("enter");
			expect(keys()).not.toContain("self-hooked-fault");
			expect(state()).toEqual(before);
			if (driver === "bun") {
				// Seal: identity expiry passes between the J write and the seal ⇒ whole rollback.
				fx.setIdentity("owner", [], { expiresAt: Date.now() + 1_500 });
				const trace = traceBun(fx.driverDatabase as Database);
				trace.hook = (sql) => {
					if (/insert into/i.test(sql) && sql.includes("_rolebook_idempotency"))
						Bun.sleepSync(1_700);
				};
				await expect(transfer("owner", "self-2")).rejects.toThrow();
				trace.hook = undefined;
				expect(keys()).not.toContain("self-2");
				fx.setIdentity("owner", []);
			}
			fx.setIdentity("gina", []);
			expect(await transfer("gina", "real-1")).toMatchObject({ ok: true, code: "APPLIED" });
			const after = state();
			expect(after.a).toEqual([{ m: "1" }]);
			expect(after.owner).toEqual([expect.objectContaining({ subject_id: "gina" })]);
			expect(after.p.length).toBeGreaterThan(before.p.length);
		} finally {
			await fx.close();
		}
	}, 60_000);
});

type Fixture = Awaited<ReturnType<typeof setup>>;

/** Writer-visible durable evidence of the folder family + A/P (every refusal leaves it unchanged). */
function writerEvidence(fx: Fixture, tenantId = TENANT) {
	return {
		members: fx.db
			.query(
				"SELECT resource_id, subject_type, subject_id, role FROM folder_rolebook_member WHERE tenant_id = ? ORDER BY 1, 2, 3",
			)
			.all(tenantId),
		invitations: fx.db
			.query(
				"SELECT invitation_id, consumed_at IS NOT NULL AS consumed, revoked_at IS NOT NULL AS revoked FROM folder_rolebook_invitation WHERE tenant_id = ? ORDER BY 1",
			)
			.all(tenantId),
		j: fx.db
			.query(
				"SELECT idempotency_key FROM folder_rolebook_idempotency WHERE tenant_id = ? ORDER BY 1",
			)
			.all(tenantId),
		a: fx.db
			.query(
				`SELECT CAST(membership_revision AS TEXT) AS m FROM main."${tables.admission}" WHERE tenant_id = ?`,
			)
			.all(tenantId),
		p: fx.db
			.query(
				`SELECT subject_type, subject_id, CAST(generation AS TEXT) AS g FROM main."${tables.principalGeneration}" WHERE tenant_id = ? ORDER BY 1, 2`,
			)
			.all(tenantId),
	};
}

/** TEST SETUP (C1 direct SQL): a stored subject-recipient invitation on f2; returns its token. */
function storedInvitation(
	fx: Fixture,
	input: {
		readonly id: string;
		readonly recipient: { readonly type: string; readonly id: string };
		readonly role: string;
		readonly createdBy: string;
	},
) {
	const secret = `stored-secret-${input.id}-0123456789abcdef`;
	const now = Date.now();
	fx.db.run(
		`INSERT INTO folder_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES (?, 'f2', ?, ?, ?, ?, ?, ?, ?, 'user', ?)`,
		[
			TENANT,
			input.id,
			input.recipient.type,
			input.recipient.id,
			input.role,
			createHmacInvitationTokens(invitationKey).digest(secret),
			now + 3_600_000,
			now,
			input.createdBy,
		],
	);
	return `${input.id}.${secret}`;
}

/** TEST SETUP: a group principal's own projection row, and a user's group facts. */
function teamProjection(
	fx: Fixture,
	id: string,
	row: { eligible?: boolean; expiresAt?: number | null; groups?: string } = {},
) {
	fx.db.run(
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'team', ?, ?, 1, '[]', ?, '{}', ?)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET eligible = excluded.eligible,
  revision = identity_projection.revision + 1, groups = excluded.groups, expires_at = excluded.expires_at`,
		[TENANT, id, row.eligible === false ? 0 : 1, row.groups ?? "[]", row.expiresAt ?? null],
	);
}
function userGroups(fx: Fixture, id: string, teams: string[]) {
	fx.db.run(
		"UPDATE identity_projection SET groups = ?, revision = revision + 1 WHERE tenant_id = ? AND subject_type = 'user' AND id = ?",
		[JSON.stringify(teams.map((team) => ({ type: "team", id: team }))), TENANT, id],
	);
}
/** TEST-ONLY corruption: remove the tenant's H row on the test's own FK-off connection. */
function removeH(fx: Fixture) {
	const saved = fx.db
		.query(`SELECT * FROM main."${tables.hierarchyTenant}" WHERE tenant_id = ?`)
		.get(TENANT) as Record<string, unknown>;
	fx.db.exec("PRAGMA foreign_keys=OFF");
	fx.db.run(`DELETE FROM main."${tables.hierarchyTenant}" WHERE tenant_id = ?`, [TENANT]);
	return () => {
		const columns = Object.keys(saved);
		fx.db.run(
			`INSERT INTO main."${tables.hierarchyTenant}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			columns.map((column) => saved[column]) as never,
		);
		fx.db.exec("PRAGMA foreign_keys=ON");
	};
}

describe.each(["bun", "libsql", "worker"] as const)(
	"writer corrections v2 on SQLite (%s)",
	(driver) => {
		test("R2: owner changeRole of a group in its own closure is SELF_PROMOTION with identical evidence", async () => {
			const fx = await setup(driver);
			try {
				teamProjection(fx, "t-b1");
				userGroups(fx, "owner", ["t-b1"]);
				// TEST SETUP (C1 direct SQL): t-b1 already holds a live reader row on f2.
				fx.db.run(
					"INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES (?, 'f2', 'team', 't-b1', 'reader', 0, 'user', 'owner')",
					[TENANT],
				);
				const before = writerEvidence(fx);
				expect(
					await fx.sharing.forTenant({ tenantId: TENANT, actor: user("owner") }).execute({
						kind: "changeRole",
						resource: ref("folder", "f2"),
						subject: { type: "team", id: "t-b1" },
						role: "viewer",
						idempotencyKey: "r2-change",
					}),
				).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
				expect(writerEvidence(fx)).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("B1/T2: step 2 on PRE-state; creator keeps ordinary authority; post-state deny/live/expired rows", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				for (const team of ["t-b1", "t-d"]) teamProjection(fx, team);
				for (const id of ["gina", "gwen", "hank", "ivan"]) fx.setIdentity(id, []);
				userGroups(fx, "gina", ["t-b1"]);
				userGroups(fx, "gwen", ["t-d"]);
				const b1 = storedInvitation(fx, {
					id: "b1",
					recipient: { type: "team", id: "t-b1" },
					role: "reader",
					createdBy: "owner",
				});
				const t2 = storedInvitation(fx, {
					id: "t2",
					recipient: user("hank"),
					role: "reader",
					createdBy: "owner",
				});
				const c1 = storedInvitation(fx, {
					id: "c1",
					recipient: user("ivan"),
					role: "reader",
					createdBy: "alice",
				});
				const d1 = storedInvitation(fx, {
					id: "d1",
					recipient: { type: "team", id: "t-d" },
					role: "mixed",
					createdBy: "owner",
				});
				userGroups(fx, "owner", ["t-b1", "t-d"]);
				const accept = (actor: string, token: string, key: string) =>
					as(actor).execute({
						kind: "acceptInvitation",
						resource: ref("folder", "f2"),
						token,
						idempotencyKey: key,
					});
				const before = writerEvidence(fx);
				expect(await accept("hank", t2, "k-t2")).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
				expect(await accept("gina", b1, "k-b1")).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
				expect(writerEvidence(fx)).toEqual(before);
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
				expect(writerEvidence(fx)).toEqual(before);
				expect(await accept("ivan", c1, "k-c1")).toMatchObject({ ok: true, code: "APPLIED" });
				fx.setIdentity("owner", admin);
				expect(await accept("hank", t2, "k-t2b")).toMatchObject({ ok: true, code: "APPLIED" });
				expect(await accept("gina", b1, "k-b1b")).toMatchObject({ ok: true, code: "APPLIED" });
				const settled = writerEvidence(fx);
				expect(await accept("gwen", d1, "k-d1")).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
				expect(writerEvidence(fx)).toEqual(settled);
				// Live deny-carrying recipient row (unchanged ⇒ refused) and expired one (replaced).
				const now = Date.now();
				for (const [team, expires] of [
					["t-e", null],
					["t-x", now - 3_600_000],
				] as const) {
					teamProjection(fx, team);
					fx.db.run(
						`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, 'f2', 'team', ?, 'restricted', ?, 'user', 'owner', ?)`,
						[TENANT, team, now - 7_200_000, expires],
					);
				}
				fx.setIdentity("gail", []);
				userGroups(fx, "gail", ["t-e", "t-x"]);
				userGroups(fx, "owner", ["t-b1", "t-d", "t-e", "t-x"]);
				const e1 = storedInvitation(fx, {
					id: "e1",
					recipient: { type: "team", id: "t-e" },
					role: "reader",
					createdBy: "owner",
				});
				const x1 = storedInvitation(fx, {
					id: "x1",
					recipient: { type: "team", id: "t-x" },
					role: "reader",
					createdBy: "owner",
				});
				const live = writerEvidence(fx);
				expect(await accept("gail", e1, "k-e1")).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
				expect(writerEvidence(fx)).toEqual(live);
				fx.db.run("DELETE FROM folder_rolebook_member WHERE tenant_id = ? AND subject_id = 't-e'", [
					TENANT,
				]);
				expect(await accept("gail", x1, "k-x1")).toMatchObject({ ok: true, code: "APPLIED" });
				expect(writerEvidence(fx).members).toContainEqual({
					resource_id: "f2",
					subject_type: "team",
					subject_id: "t-x",
					role: "reader",
				});
			} finally {
				await fx.close();
			}
		}, 90_000);

		test("B4: acceptance for a known-ineligible/expired team refuses; malformed typed; eligible applies", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				teamProjection(fx, "t-b4");
				fx.setIdentity("gina", []);
				userGroups(fx, "gina", ["t-b4"]);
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
				const before = writerEvidence(fx);
				teamProjection(fx, "t-b4", { eligible: false });
				expect(await accept("b4-1")).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
				teamProjection(fx, "t-b4", { expiresAt: Date.now() - 3_600_000 });
				expect(await accept("b4-2")).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
				expect(writerEvidence(fx)).toEqual(before);
				teamProjection(fx, "t-b4", { groups: '{"x":1}' });
				// C0-1: malformed team projection ⇒ thrown typed `identity_unavailable`, no effect.
				await expectHierarchyRefusal(accept("b4-3"), "identity_unavailable");
				expect(writerEvidence(fx)).toEqual(before);
				teamProjection(fx, "t-b4");
				expect(await accept("b4-4")).toMatchObject({ ok: true, code: "APPLIED" });
				expect(writerEvidence(fx).members).toContainEqual({
					resource_id: "f2",
					subject_type: "team",
					subject_id: "t-b4",
					role: "reader",
				});
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("B2/B3: absent physical target ⇒ ordinary after health/identity; extant link-less/broken ⇒ corrupt", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				fx.setIdentity("gina", []);
				fx.db.run(
					`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'mallory', 1, 1, '[]', '{"x":1}', '{}', NULL)`,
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
				const read = (actor: string, type: string, id: string) =>
					refusal(as(actor).authorize({ resource: ref(type, id), action: "read" }));
				const permissions = (actor: string, type: string, id: string) =>
					refusal(as(actor).permissions({ resource: ref(type, id) }));
				const before = writerEvidence(fx);
				for (const id of ["nope", "not-a-uuid"])
					expect(await grant("alice", "folder", id, `m1-${id}`)).toMatchObject({
						ok: false,
						code: "NOT_FOUND_OR_DENIED",
					});
				expect(await accept("nope", "m2")).toMatchObject({
					ok: false,
					code: "INVITATION_UNAVAILABLE",
				});
				expect(
					await as("alice").execute({
						kind: "revokeInvitation",
						resource: ref("folder", "nope"),
						invitationId: "nope",
						idempotencyKey: "m3",
					}),
				).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
				expect(await read("alice", "folder", "nope")).toMatchObject({
					resolved: { allowed: false },
				});
				expect(await permissions("alice", "folder", "nope")).not.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
				});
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
				expect(writerEvidence(fx)).toEqual(before);
				// Stale reference after a lifecycle delete: no outage.
				const d1 = fx.revisionOf("document", "d1");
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
				expect(await read("alice", "document", "d1")).toMatchObject({
					resolved: { allowed: false },
				});
				expect(await grant("alice", "document", "d1", "m6")).toMatchObject({
					ok: false,
					code: "NOT_FOUND_OR_DENIED",
				});
				// Extant link-less row and a present-but-broken chain: typed corrupt.
				fx.db.run(
					"INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'f-unlinked', 'v1', 'private')",
					[TENANT],
				);
				fx.db.run(
					`UPDATE main."${tables.link}" SET parent_type = 'folder', parent_id = 'f1' WHERE tenant_id = ? AND resource_type = 'folder' AND resource_id = 'f3'`,
					[TENANT],
				);
				const settled = writerEvidence(fx);
				for (const id of ["f-unlinked", "f3"]) {
					await expectHierarchyRefusal(grant("alice", "folder", id, `m7-${id}`), "corrupt");
					expect(await read("alice", "folder", id)).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "corrupt",
					});
				}
				await expectHierarchyRefusal(accept("f-unlinked", "m8"), "corrupt");
				expect(await permissions("alice", "folder", "f-unlinked")).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "corrupt",
				});
				expect(writerEvidence(fx)).toEqual(settled);
				// Tenant-level unavailability outranks both: floor, bad H, replaced bootstrap.
				const badHealth = async (reason: string) => {
					for (const id of ["nope", "f-unlinked"]) {
						await expectHierarchyRefusal(
							grant("alice", "folder", id, `bh-${reason}-${id}`),
							reason,
						);
						await expectHierarchyRefusal(accept(id, `bha-${reason}-${id}`), reason);
						expect(await read("alice", "folder", id)).toMatchObject({
							code: "HIERARCHY_UNAVAILABLE",
							reason,
						});
					}
					expect(writerEvidence(fx)).toEqual(settled);
				};
				fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 2`);
				await badHealth("protocol_floor");
				fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 1`);
				const restoreH = removeH(fx);
				await badHealth("corrupt");
				restoreH();
				expect(await grant("alice", "folder", "nope", "bh-restored")).toMatchObject({
					code: "NOT_FOUND_OR_DENIED",
				});
				fx.db.run("UPDATE tenant_admin SET incarnation = '2'");
				await badHealth("corrupt");
				fx.db.run("UPDATE tenant_admin SET incarnation = '1'");
				expect(await grant("alice", "folder", "nope", "bb-restored")).toMatchObject({
					code: "NOT_FOUND_OR_DENIED",
				});
			} finally {
				await fx.close();
			}
		}, 120_000);

		test("orphan classification: surviving link + deleted application row ⇒ typed corrupt on writers and reads; both-absent stays ordinary", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				fx.setIdentity("gina", []);
				expect(
					await fx.as("alice").create({
						resource: ref("folder", "f-orphan"),
						parent: ref("workspace", "w1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("folder", "f-orphan"),
					}),
				).toMatchObject({ status: "applied" });
				// C1 out-of-band delete of the application row; the link survives (constraints untouched).
				fx.db.run("DELETE FROM folder WHERE workspace_id = ? AND id = 'f-orphan'", [TENANT]);
				expect(
					fx.db
						.query(
							`SELECT 1 FROM main."${tables.link}" WHERE tenant_id = ? AND resource_type = 'folder' AND resource_id = 'f-orphan'`,
						)
						.all(TENANT),
				).toHaveLength(1);
				const settled = writerEvidence(fx);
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
				for (const actor of ["alice", "erin"]) {
					expect(
						await refusal(as(actor).authorize({ resource: ref("folder", id), action: "read" })),
					).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
					expect(
						await refusal(as(actor).permissions({ resource: ref("folder", id) })),
					).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				}
				expect(writerEvidence(fx)).toEqual(settled);
				// True both-absent: ordinary privacy, identity precedence kept.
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
				// Tenant-level unavailability and a replaced bootstrap outrank the orphan.
				fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 2`);
				expect(
					await refusal(as("alice").authorize({ resource: ref("folder", id), action: "read" })),
				).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "protocol_floor" });
				fx.db.run(`UPDATE main."${tables.admission}" SET protocol_floor = 1`);
				fx.db.run("UPDATE tenant_admin SET incarnation = '2'");
				await expectHierarchyRefusal(
					as("alice").execute({
						kind: "grantRole",
						resource: ref("folder", id),
						subject: user("gina"),
						role: "viewer",
						idempotencyKey: "orph-b",
					}),
					"corrupt",
				);
				fx.db.run("UPDATE tenant_admin SET incarnation = '1'");
				expect(writerEvidence(fx)).toEqual(settled);
			} finally {
				await fx.close();
			}
		}, 120_000);

		test("B2 precedence: a stale policy receipt outranks absent and extant link-less targets", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				fx.setIdentity("gina", []);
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
				fx.db.run(
					"INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'f-unlinked', 'v1', 'private')",
					[TENANT],
				);
				const before = writerEvidence(fx);
				for (const id of ["nope", "f-unlinked"]) {
					// C0-1: the writer raises the thrown typed `policy_incompatible`, matching the read.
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
					expect(
						await refusal(as("alice").authorize({ resource: ref("folder", id), action: "read" })),
					).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
				}
				expect(writerEvidence(fx)).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("T1/EW1: the SAME writers apply with H; without the H row they refuse with no effect", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				for (const id of ["gina", "hank"]) fx.setIdentity(id, []);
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
				const restore = removeH(fx);
				const before = writerEvidence(fx);
				const trace = driver === "bun" ? traceBun(fx.driverDatabase as Database) : undefined;
				for (const attempt of attempts) {
					if (trace) trace.statements.length = 0;
					// C0-1: the missing H row raises the thrown typed `corrupt` at H.
					await expectHierarchyRefusal(attempt(), "corrupt");
					if (trace) {
						const hAt = trace.statements.findIndex(
							(sql) => sql.includes(tables.hierarchyTenant) && sql.includes("typeof(revision)"),
						);
						expect(hAt).toBeGreaterThanOrEqual(0);
						// Nothing after the H read but the rollback.
						expect(trace.statements.slice(hAt + 1)).toEqual(["ROLLBACK"]);
					}
				}
				expect(writerEvidence(fx)).toEqual(before);
				restore();
				for (const attempt of attempts) expect(await attempt()).toMatchObject({ ok: true });
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("DS-4 expiry shortening: owner-only lift, owner DS-2-gated; equal/later/removed not a lift; exact ms", async () => {
			const fx = await setup(driver);
			try {
				const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				fx.setIdentity("hank", []);
				const change = (actor: string, role: string, expiresAt: Date | null, key: string) =>
					as(actor).execute({
						kind: "changeRole",
						resource: ref("folder", "f2"),
						subject: user("hank"),
						role,
						expiresAt,
						idempotencyKey: key,
					});
				const stored = () =>
					fx.db
						.query(
							"SELECT role, expires_at AS expires FROM folder_rolebook_member WHERE tenant_id = ? AND resource_id = 'f2' AND subject_id = 'hank'",
						)
						.get(TENANT);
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
				const before = writerEvidence(fx);
				expect(await change("alice", "mixed", at(1000), "x1")).toMatchObject({
					ok: false,
					code: "INHERITED_SCOPE_UNSUPPORTED",
				});
				expect(await change("owner", "mixed", at(1000), "x2")).toMatchObject({
					ok: false,
					code: "FORBIDDEN",
				});
				expect(writerEvidence(fx)).toEqual(before);
				fx.setIdentity("owner", admin);
				expect(await change("owner", "mixed", at(1000), "x3")).toMatchObject({ ok: true });
				expect(stored()).toEqual({ role: "mixed", expires: base + 1000 });
				expect(await change("alice", "mixed", at(1000), "x4")).toMatchObject({ ok: true });
				expect(await change("alice", "mixed", at(2000), "x5")).toMatchObject({ ok: true });
				expect(await change("alice", "mixed", at(1500), "x6")).toMatchObject({
					ok: false,
					code: "INHERITED_SCOPE_UNSUPPORTED",
				});
				expect(await change("alice", "mixed", null, "x7")).toMatchObject({ ok: true });
				expect(stored()).toEqual({ role: "mixed", expires: null });
				// Exact millisecond comparison: stored +124 vs new +123 is a lift; equal is not.
				const setStored = (offset: number) =>
					fx.db.run(
						"UPDATE folder_rolebook_member SET expires_at = ? WHERE tenant_id = ? AND resource_id = 'f2' AND subject_id = 'hank'",
						[base + offset, TENANT],
					);
				setStored(3124);
				expect(await change("alice", "mixed", at(3123), "x8")).toMatchObject({
					ok: false,
					code: "INHERITED_SCOPE_UNSUPPORTED",
				});
				setStored(3123);
				expect(await change("alice", "mixed", at(3123), "x9")).toMatchObject({ ok: true });
				expect(await change("alice", "reader", null, "x10")).toMatchObject({
					ok: false,
					code: "INHERITED_SCOPE_UNSUPPORTED",
				});
			} finally {
				await fx.close();
			}
		}, 90_000);
	},
);

describe("SQLite writer trace for every family + seal (bun)", () => {
	test("each family: BEGIN IMMEDIATE, B first, no write before H but B, writes after H; seal refuses", async () => {
		const fx = await setup("bun");
		try {
			const as = (id: string) => fx.sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			for (const id of ["gina", "hank"]) fx.setIdentity(id, []);
			const trace = traceBun(fx.driverDatabase as Database);
			const WRITE = /^\s*(insert|update|delete)\b/i;
			const traced = async (label: string, run: () => Promise<unknown>) => {
				trace.statements.length = 0;
				const result = await run();
				expect({ label, result }).toMatchObject({ label, result: { ok: true } });
				const barrier = trace.statements.findIndex((sql) => sql.includes("_tenant_writer_barrier"));
				let begin = barrier;
				while (begin > 0 && !/^BEGIN/i.test(trace.statements[begin] ?? "")) begin -= 1;
				expect({ label, begin: trace.statements[begin] }).toMatchObject({
					label,
					begin: expect.stringMatching(/^BEGIN IMMEDIATE/i),
				});
				const commit = trace.statements.indexOf("COMMIT", barrier);
				const inside = trace.statements.slice(begin + 1, commit);
				const hAt = inside.findIndex(
					(sql) => sql.includes(tables.hierarchyTenant) && sql.includes("typeof(revision)"),
				);
				expect({ label, hAt: hAt > 0 }).toEqual({ label, hAt: true });
				for (const sql of inside.slice(0, hAt + 1).filter((item) => WRITE.test(item)))
					expect({ label, sql }).toMatchObject({
						label,
						sql: expect.stringContaining("_tenant_writer_barrier"),
					});
				const after = inside.slice(hAt + 1).filter((item) => WRITE.test(item));
				expect({ label, writes: after.length > 0 }).toEqual({ label, writes: true });
				// P before effects/A/J among the writes after H.
				const ranks = after
					.map((sql) => rankOf(sql))
					.filter((rank): rank is number => rank !== undefined && rank >= 7);
				expect({ label, ranks }).toEqual({ label, ranks: [...ranks].sort((a, b) => a - b) });
				return result;
			};
			await traced("grant", () =>
				as("alice").execute({
					kind: "grantRole",
					resource: ref("folder", "f1"),
					subject: user("hank"),
					role: "viewer",
					idempotencyKey: "tr-1",
				}),
			);
			await traced("change", () =>
				as("alice").execute({
					kind: "changeRole",
					resource: ref("folder", "f1"),
					subject: user("hank"),
					role: "reader",
					idempotencyKey: "tr-2",
				}),
			);
			await traced("revoke", () =>
				as("alice").execute({
					kind: "revokeMember",
					resource: ref("folder", "f1"),
					subject: user("hank"),
					idempotencyKey: "tr-3",
				}),
			);
			const issued = (await traced("issue", () =>
				as("alice").execute({
					kind: "issueInvitation",
					resource: ref("folder", "f2"),
					recipient: { type: "subject", subject: user("gina") },
					role: "reader",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: "tr-4",
				} as never),
			)) as { invitation?: { token: string } };
			await traced("accept", () =>
				as("gina").execute({
					kind: "acceptInvitation",
					resource: ref("folder", "f2"),
					token: issued.invitation?.token ?? "",
					idempotencyKey: "tr-5",
				}),
			);
			const second = (await as("alice").execute({
				kind: "issueInvitation",
				resource: ref("folder", "f2"),
				recipient: { type: "subject", subject: user("hank") },
				role: "viewer",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "tr-6",
			} as never)) as { invitation?: { token: string } };
			await traced("revokeInvitation", () =>
				as("alice").execute({
					kind: "revokeInvitation",
					resource: ref("folder", "f2"),
					invitationId: (second.invitation?.token ?? "").split(".")[0] ?? "",
					idempotencyKey: "tr-7",
				}),
			);
			await traced("transfer", () =>
				as("owner").execute({
					kind: "transferOwnership",
					resource: ref("document", "d1"),
					to: user("gina"),
					idempotencyKey: "tr-8",
				}),
			);
			// Seal: the actor's projection expires between the decision and the lease-clock seal.
			fx.setIdentity("alice", admin, { expiresAt: Date.now() + 1_500 });
			trace.hook = (sql) => {
				if (/insert into/i.test(sql) && sql.includes("_rolebook_idempotency")) Bun.sleepSync(1_700);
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
				fx.db
					.query(
						"SELECT 1 FROM folder_rolebook_member WHERE resource_id = 'f1' AND subject_id = 'gina'",
					)
					.all(),
			).toEqual([]);
			expect(writerEvidence(fx).j).not.toContainEqual({ idempotency_key: "seal-1" });
		} finally {
			await fx.close();
		}
	}, 90_000);
});

/**
 * A versioned Sharing whose adapters AND policy store run over `executor` (a test-only wrapper
 * of the fixture's executor): hierarchy commands require ONE executor for both.
 */
async function sharingOver(
	fx: Awaited<ReturnType<typeof setup>>,
	executor: ParameterizedSqliteExecutor,
) {
	const resources = Object.fromEntries(
		TYPES.map((type) => {
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: hierarchyFamily(type).descriptor,
				lockEligibleSubjects: fx.projection.lockEligibleSubjects,
				fencePolicy: createSqlitePolicyFence(),
			});
			configureSqliteAdapterHierarchyReads(adapter, {
				authorityEpoch: EPOCH,
				configurationGeneration: fx.generation,
				identity: fx.projection.identity,
				fences: fx.projection,
				bootstrap: fx.bootstrapProvider,
			});
			return [type, sharingConfig(type, adapter)];
		}),
	);
	return createVersionedSharing({
		definition: defineSharing({ policy, resources: resources as never }),
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: createSqlitePolicyStore({ executor }),
	});
}

/**
 * C0-3 (stale command graph): a stale command graph must never quarantine.
 * G2 re-parents `document` directly under `workspace` (document→workspace is legal only in G2;
 * Sharing forbids recursive Sharing types, so recursion is not the skew used here). The command
 * digest is graph-independent, so a facade built from G1 carries the SAME configuration
 * generation; only the pre-walk current-policy/graph proof separates it from the active G2.
 */
const policyG2 = definePolicy({
	...policy,
	version: "2",
	resources: {
		...policy.resources,
		document: { parent: "workspace", actions: ["read", "manage", "delete", "move"] },
	},
	// Folder-scoped roles may no longer carry document rules (documents leave the folder subtree).
	roles: {
		...policy.roles,
		folder_reader: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		folder_restricted: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		folder_mixed: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
} as never) as unknown as typeof policy;

describe.each(["bun", "libsql", "worker"] as const)(
	"C0-3 stale command graph on SQLite (%s)",
	(driver) => {
		const control = (fx: Awaited<ReturnType<typeof setup>>) => ({
			snapshot: fx.snapshot(),
			a: fx.db
				.query(
					`SELECT state, resumes_state, CAST(lifecycle_generation AS TEXT) AS lifecycle, receipt_digest, quarantine_type, quarantine_id, quarantine_reason FROM main."${tables.admission}"`,
				)
				.all(),
			b: fx.db
				.query(
					`SELECT tenant_id, CAST(revision AS TEXT) AS revision, enrollment_lifecycle FROM main."${tables.barrier}" ORDER BY 1`,
				)
				.all(),
		});

		test("a G1 facade against active G2: create/move/delete refuse policy_incompatible before any walk; store helpers too; G2 applies", async () => {
			const fx = await setup(driver, { activePolicy: policyG2 });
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
				const before = control(fx);
				expect(before.a).toEqual([
					expect.objectContaining({ state: "active", quarantine_reason: null }),
				]);
				const dn = fx.revisionOf("document", "dn");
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
					// No H advance, no link/row/owner/P change, admission state + lifecycle unchanged,
					// no quarantine write, no B change.
					expect(control(fx)).toEqual(before);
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
				expect(control(fx)).toEqual(before);
				// The current graph: the chain is valid, nothing to quarantine.
				expect(
					await fx.hierarchy.confirmQuarantine(
						fx.activeGraph,
						TENANT,
						EPOCH,
						ref("document", "dn"),
					),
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
				const moved = fx.revisionOf("document", "dn");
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
				expect(control(fx).a).toEqual([
					expect.objectContaining({ state: "active", quarantine_reason: null }),
				]);
			} finally {
				await fx.close();
			}
		}, 60_000);

		/**
		 * A facade whose policy store runs over a gated executor: after the detecting transaction
		 * rejects with a `corrupt` outcome, `gate.hook` runs ONCE before the next (confirmation)
		 * transaction opens — the window between R6 §7's detection and its separate confirmation.
		 */
		const gatedFacade = async (fx: Awaited<ReturnType<typeof setup>>) => {
			const gate: {
				detected: boolean;
				hook?: (() => Promise<void>) | undefined;
				/** Ordered evidence: detection, the hook, then the confirmation transaction's outcome. */
				events: string[];
			} = { detected: false, events: [] };
			const gated: ParameterizedSqliteExecutor = {
				query: (sql, values) => fx.executor.query(sql, values),
				async transaction(options, operation) {
					const hook = gate.detected ? gate.hook : undefined;
					if (hook) {
						gate.hook = undefined;
						await hook();
						gate.events.push("hook-done");
					}
					try {
						const result = await fx.executor.transaction(options, operation);
						if (hook) gate.events.push("confirmation-committed");
						return result;
					} catch (error) {
						if ((error as { result?: { status?: string } })?.result?.status === "corrupt") {
							gate.detected = true;
							gate.events.push("detected-corrupt");
						} else if (hook)
							gate.events.push(
								`confirmation-refused:${(error as { reason?: string })?.reason ?? String(error)}`,
							);
						throw error;
					}
				},
			};
			const sharing = await sharingOver(fx, gated);
			return {
				gate,
				as: (id: string) =>
					fx.facadeFor(sharing as never).forTenant({ tenantId: TENANT, actor: user(id) }),
			};
		};
		// TEST-ONLY corruption: f3's ancestor w2 recorded at height 0 (below its child) — detected by
		// the walk as `height_below_child`, while publication's HW-8 parent-type scan still accepts
		// every stored edge (so a publication can land between detection and confirmation).
		const corruptF3 = (fx: Awaited<ReturnType<typeof setup>>) =>
			fx.db.run(
				`UPDATE main."${tables.link}" SET subtree_height = 0 WHERE tenant_id = ? AND resource_type = 'workspace' AND resource_id = 'w2'`,
				[TENANT],
			);
		const createUnderF3 = (facade: Awaited<ReturnType<typeof gatedFacade>>, id: string) =>
			facade.as("alice").create({
				resource: ref("document", id),
				parent: ref("folder", "f3"),
				occurredAt: new Date(),
				createResource: async () => "applied" as const,
			});

		test("failed confirmation makes no quarantine claim; disjoint commands proceed; the same path re-detects and confirms", async () => {
			const fx = await setup(driver);
			try {
				const facade = await gatedFacade(fx);
				corruptF3(fx);
				const before = control(fx);
				facade.gate.hook = async () => {
					throw new Error("TEST: the confirmation transaction fails to open");
				};
				await expectHierarchyRefusal(createUnderF3(facade, "dc1"), "corrupt");
				expect(facade.gate.hook).toBeUndefined();
				// The hook threw before the confirmation transaction could open.
				expect(facade.gate.events).toEqual(["detected-corrupt"]);
				expect(control(fx)).toEqual(before);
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
				expect(control(fx).a).toEqual([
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
				const quarantined = control(fx);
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
				expect(control(fx)).toEqual(quarantined);
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("store helper: a publication between detection and its separate confirmation ⇒ no quarantine claim", async () => {
			const fx = await setup(driver);
			try {
				corruptF3(fx);
				const before = control(fx);
				const events: string[] = [];
				let detected = false;
				let hook: (() => Promise<void>) | undefined = async () => {
					events.push("publishing");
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
					);
				};
				// The unexported store helper over a gated wrapper of the fixture executor: the hook runs
				// once, after the detecting transaction rejected with its corruption finding.
				const gated: ParameterizedSqliteExecutor = {
					query: (sql, values) => fx.executor.query(sql, values),
					async transaction(options, operation) {
						const pending = detected ? hook : undefined;
						if (pending) {
							hook = undefined;
							await pending();
						}
						try {
							const result = await fx.executor.transaction(options, operation);
							if (pending) events.push("confirmation-committed");
							return result;
						} catch (error) {
							if ((error as { result?: { status?: string } })?.result?.status === "corrupt") {
								detected = true;
								events.push("detected-corrupt");
							} else if (pending)
								events.push(
									`confirmation-refused:${(error as { reason?: string })?.reason ?? String(error)}`,
								);
							throw error;
						}
					},
				};
				const store = createSqliteHierarchyStore({
					executor: gated,
					policyStore: { tablePrefix: "rolebook" },
					bootstrap: fx.bootstrapProvider,
				});
				await expectHierarchyRefusal(
					store.structure(
						graph,
						TENANT,
						{ authorityEpoch: EPOCH, states: ["active"] },
						{
							kind: "create",
							target: ref("document", "ds1"),
							parent: ref("folder", "f3"),
						},
					),
					"corrupt",
				);
				expect(events).toEqual([
					"detected-corrupt",
					"publishing",
					"confirmation-refused:policy_incompatible",
				]);
				// Detection answered `corrupt`; the refused confirmation made no quarantine claim.
				expect(control(fx)).toEqual(before);
				// Afterwards the stale store helper is refused before any walk.
				await expectHierarchyRefusal(
					store.structure(
						graph,
						TENANT,
						{ authorityEpoch: EPOCH, states: ["active"] },
						{
							kind: "create",
							target: ref("document", "ds2"),
							parent: ref("folder", "f3"),
						},
					),
					"policy_incompatible",
				);
				expect(control(fx)).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("confirmation-policy race: a publication between detection and confirmation ⇒ no quarantine", async () => {
			const fx = await setup(driver);
			try {
				const facade = await gatedFacade(fx);
				corruptF3(fx);
				const before = control(fx);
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
				expect(facade.gate.events).toEqual([
					"detected-corrupt",
					"publishing",
					"hook-done",
					"confirmation-refused:policy_incompatible",
				]);
				// The stale (G1) detection did not become a quarantine under G2.
				expect(control(fx)).toEqual(before);
				// Afterwards the stale facade is refused before any walk; the store helper confirmation
				// with the stale graph likewise; still no lifecycle change.
				await expectHierarchyRefusal(createUnderF3(facade, "dr2"), "policy_incompatible");
				await expectHierarchyRefusal(
					fx.hierarchy.confirmQuarantine(graph, TENANT, EPOCH, ref("folder", "f3")),
					"policy_incompatible",
				);
				expect(control(fx)).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);
	},
);

/**
 * C0-4 (all-family profile binding): every SQLite command attempt proves EVERY bound family's immutable
 * profile binding first — before B/A/H or any command work — with the exact `profile_*` reason.
 * The tampered family (`extra`) is NOT named by the root create below: only the all-family proof
 * can see it. TEST-ONLY tamper through the admin connection; each guard trigger is dropped and
 * then recreated from its own saved `sqlite_master` SQL.
 */
describe.each(["bun", "libsql", "worker"] as const)(
	"C0-4 SQLite command profile proof (%s)",
	(driver) => {
		test("an unrelated family unbound or mismatched refuses a root create with the exact profile_* reason before B/A/H; restored, it applies", async () => {
			const fx = await setup(driver);
			try {
				const withoutTriggers = async (table: string, work: () => Promise<void> | void) => {
					const saved = fx.db
						.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
						.all(table) as { name: string; sql: string }[];
					for (const trigger of saved) fx.db.run(`DROP TRIGGER main."${trigger.name}"`);
					try {
						await work();
					} finally {
						for (const trigger of saved) fx.db.run(trigger.sql);
					}
				};
				const binding = "rolebook_descriptor_hierarchy_binding";
				const registry = tables.descriptorProfile;
				const rootCreate = (id: string) =>
					fx.as("alice").create({
						resource: ref("workspace", id),
						parent: null,
						occurredAt: new Date(),
						createResource: fx.insertRow("workspace", id),
					});
				const trace = driver === "bun" ? traceBun(fx.driverDatabase as Database) : undefined;
				const controlNames = [
					tables.barrier,
					tables.admission,
					tables.hierarchyTenant,
					tables.link,
					tables.principalGeneration,
				];
				const refusedBeforeControl = async (reason: string, id: string) => {
					const before = {
						snapshot: fx.snapshot(),
						b: fx.db.query(`SELECT * FROM main."${tables.barrier}"`).all(),
					};
					if (trace) trace.statements.length = 0;
					await expectHierarchyRefusal(rootCreate(id), reason);
					if (trace) {
						expect(trace.statements.length).toBeGreaterThan(0);
						for (const sql of trace.statements)
							for (const name of controlNames) expect(sql.includes(name)).toBe(false);
					}
					expect({
						snapshot: fx.snapshot(),
						b: fx.db.query(`SELECT * FROM main."${tables.barrier}"`).all(),
					}).toEqual(before);
				};
				// Mismatch: the database-wide binding of `extra` re-pointed to another profile.
				await withoutTriggers(binding, async () => {
					fx.db.run(
						`UPDATE main."${binding}" SET profile_id = 'other-profile' WHERE sharing_table_prefix = 'extra'`,
					);
					try {
						await refusedBeforeControl("profile_mismatch", "w8");
					} finally {
						fx.db.run(
							`UPDATE main."${binding}" SET profile_id = ? WHERE sharing_table_prefix = 'extra'`,
							[tables.profileId],
						);
					}
				});
				// Unbound: `extra`'s registry row absent.
				const row = fx.db
					.query(`SELECT * FROM main."${registry}" WHERE sharing_table_prefix = 'extra'`)
					.get() as Record<string, string | number | null>;
				expect(row).toBeTruthy();
				await withoutTriggers(registry, async () => {
					fx.db.run(`DELETE FROM main."${registry}" WHERE sharing_table_prefix = 'extra'`);
					try {
						await refusedBeforeControl("profile_unbound", "w9");
					} finally {
						const columns = Object.keys(row);
						fx.db.run(
							`INSERT INTO main."${registry}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
							columns.map((column) => row[column] ?? null),
						);
					}
				});
				// Restored: the same root create applies.
				expect(await rootCreate("w9")).toMatchObject({ status: "applied" });
				// The database-wide binding table itself dropped: unbound, never a raw driver error.
				fx.db.run(`DROP TABLE main."${binding}"`);
				await refusedBeforeControl("profile_unbound", "w10");
			} finally {
				await fx.close();
			}
		}, 60_000);
	},
);

/**
 * C0-4 (shared actor-expiry decoder): the command authority scan and the enrolled-writer mutation scan
 * share ONE actor-expiry decoder — finite safe integers as `number` OR `bigint`. A test-only
 * driver shim returns every `expires_at` as `bigint` (what a safe-integers driver returns);
 * before C0-4 the command scan refused that live membership as evidence_incomplete.
 */
function bigintExpiries(
	inner: ParameterizedSqliteExecutor,
	toBigint: (milliseconds: number) => bigint,
): ParameterizedSqliteExecutor {
	const wrap = (executor: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor => ({
		query: (async (sql: string, values?: Parameters<ParameterizedSqliteExecutor["query"]>[1]) => {
			const result = await executor.query(sql, values);
			return {
				...result,
				rows: result.rows.map((row) =>
					typeof row.expires_at === "number"
						? { ...row, expires_at: toBigint(row.expires_at) }
						: row,
				),
			};
		}) as ParameterizedSqliteExecutor["query"],
		transaction: (options, operation) => executor.transaction(options, (tx) => operation(wrap(tx))),
	});
	return wrap(inner);
}

describe.each(["bun", "libsql", "worker"] as const)(
	"C0-4 SQLite expiry decoder parity (%s)",
	(driver) => {
		const withExpiringMembership = (fx: Awaited<ReturnType<typeof setup>>) => {
			// TEST SETUP (C1 direct SQL): a LIVE finite-expiry membership of the actor alice.
			fx.db.run(
				"INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, 'f2', 'user', 'alice', 'viewer', 0, 'user', 'owner', ?)",
				[TENANT, Date.now() + 3_600_000],
			);
			fx.setIdentity("gina", []);
		};

		test("a safe bigint expiry is the same live membership on the command and the mutation path", async () => {
			const fx = await setup(driver);
			try {
				withExpiringMembership(fx);
				const sharing = await sharingOver(
					fx,
					bigintExpiries(fx.executor, (at) => BigInt(at)),
				);
				const commands = fx.facadeFor(sharing as never).forTenant({
					tenantId: TENANT,
					actor: user("alice"),
				});
				// A move is the command whose DS evidence scans the actor's own membership rows.
				const d1 = fx.revisionOf("document", "d1");
				expect(
					await commands.move({
						resource: ref("document", "d1"),
						parent: ref("folder", "f2"),
						expectedResourceVersion: d1?.version ?? "",
						expectedSharingRevision: d1?.revision ?? "",
					}),
				).toMatchObject({ status: "applied" });
				expect(
					await sharing.forTenant({ tenantId: TENANT, actor: user("alice") }).execute({
						kind: "grantRole",
						resource: ref("folder", "f1"),
						subject: user("gina"),
						role: "viewer",
						idempotencyKey: "bigint-grant",
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("an unsafe bigint expiry is refused identically on both paths, with no effect", async () => {
			const fx = await setup(driver);
			try {
				withExpiringMembership(fx);
				const sharing = await sharingOver(
					fx,
					bigintExpiries(fx.executor, () => BigInt(Number.MAX_SAFE_INTEGER) + 1n),
				);
				const before = fx.snapshot();
				const d1 = fx.revisionOf("document", "d1");
				const commandOutcome = await refusal(
					fx
						.facadeFor(sharing as never)
						.forTenant({ tenantId: TENANT, actor: user("alice") })
						.move({
							resource: ref("document", "d1"),
							parent: ref("folder", "f2"),
							expectedResourceVersion: d1?.version ?? "",
							expectedSharingRevision: d1?.revision ?? "",
						}),
				);
				expect(commandOutcome).toMatchObject({ code: "DELEGATION_UNAVAILABLE" });
				expect(
					await sharing.forTenant({ tenantId: TENANT, actor: user("alice") }).execute({
						kind: "grantRole",
						resource: ref("folder", "f1"),
						subject: user("gina"),
						role: "viewer",
						idempotencyKey: "unsafe-grant",
					}),
				).toMatchObject({ ok: false, code: "DELEGATION_UNAVAILABLE" });
				expect(fx.snapshot()).toEqual(before);
			} finally {
				await fx.close();
			}
		}, 60_000);
	},
);

/**
 * Command facade construction and the P prefix for grouped actors: a configured hierarchy type
 * served by an adapter that is not a registered first-party SQLite adapter refuses at construction;
 * an actor with a group takes one principal-generation row per principal (subject AND group)
 * before effects (the backend sorts the keys; the trace carries no bound values to compare).
 */
describe.each(["bun", "libsql", "worker"] as const)(
	"SQLite command facade construction and P (%s)",
	(driver) => {
		test("a configured type without a first-party SQLite adapter refuses facade construction", async () => {
			const fx = await setup(driver);
			try {
				// A structural copy is not the registered first-party adapter (registration is by identity).
				const copied = { ...(fx.resources.folder as { adapter: object }).adapter };
				const sharing = await fx.sharingFor({
					...fx.resources,
					folder: sharingConfig("folder", copied),
				} as never);
				expect(() => fx.facadeFor(sharing as never)).toThrow(
					"Hierarchy type folder needs a first-party SQLite adapter",
				);
			} finally {
				await fx.close();
			}
		}, 60_000);

		test("a grouped actor's command ensures P for its subject and every group", async () => {
			const fx = await setup(driver);
			try {
				teamProjection(fx, "t-p");
				userGroups(fx, "alice", ["t-p"]);
				const generations = () =>
					fx.db
						.query(
							`SELECT subject_type, subject_id FROM main."${tables.principalGeneration}" WHERE tenant_id = ? AND subject_id IN ('alice', 't-p') ORDER BY 1, 2`,
						)
						.all(TENANT);
				const trace = driver === "bun" ? traceBun(fx.driverDatabase as Database) : undefined;
				expect(
					await fx.as("alice").create({
						resource: ref("document", "dg"),
						parent: ref("folder", "f1"),
						occurredAt: new Date(),
						createResource: fx.insertRow("document", "dg"),
					}),
				).toMatchObject({ status: "applied" });
				expect(generations()).toEqual([
					{ subject_type: "team", subject_id: "t-p" },
					{ subject_type: "user", subject_id: "alice" },
				]);
				if (trace) {
					const inserts = trace.statements.filter(
						(sql) => sql.includes(tables.principalGeneration) && sql.startsWith("INSERT"),
					);
					expect(inserts.length).toBeGreaterThanOrEqual(2);
				}
			} finally {
				await fx.close();
			}
		}, 60_000);
	},
);

test("enrolled governance refuses direct mutation and applies grant, change, revoke, and transfer", async () => {
	const fx = await setup("bun");
	const tenantId = TENANT;
	const folderId = "f2";
	const plainFolderId = "f3";
	const target = user("frank");
	const heir = user("bob");
	type HierarchyType = (typeof TYPES)[number];
	try {
		const ordinaryOwner = fx.sharing.forTenant({ tenantId, actor: user("owner") });
		const ordinaryAlice = fx.sharing.forTenant({ tenantId, actor: user("alice") });
		const ordinaryMembers = async () =>
			(
				await fx.executor.query<{ role: string }>(
					"SELECT role FROM folder_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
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
		await applySqliteGovernanceMigrations(fx.executor, { tablePrefix: "gov" });
		const policyFence = createSqlitePolicyFence();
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
			return createSqliteGovernanceAttachment({
				executor: fx.executor,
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
			const adapter = createSqliteSharingAdapter({
				executor: fx.executor,
				resource: hierarchyFamily(type).descriptor,
				fencePolicy: policyFence,
				...governed.adapterOptions,
			});
			configureSqliteAdapterHierarchyReads(adapter, {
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
					"SELECT role FROM folder_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					[tenantId, resourceId, subjectId],
				)
			).rows;
		const owners = async (resourceId: string) =>
			(
				await fx.executor.query<{ subject_id: string }>(
					"SELECT subject_id FROM folder_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					[tenantId, resourceId],
				)
			).rows;
		const requestRows = async (requestId: string) =>
			(
				await fx.executor.query<{ request_id: string; requester_id: string }>(
					"SELECT request_id, requester_id FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
					[tenantId, requestId],
				)
			).rows;
		const requestStatus = async (requestId: string) =>
			(
				await fx.executor.query<{ status: string }>(
					"SELECT status FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
					[tenantId, requestId],
				)
			).rows;
		const approvals = async (requestId: string) =>
			(
				await fx.executor.query<{ approver_id: string }>(
					"SELECT approver_id FROM gov_governance_approval WHERE tenant_id = ? AND request_id = ? ORDER BY approver_id",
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
					"SELECT governance_rule_revision, threshold, status FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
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
					"SELECT request_id FROM gov_governance_request WHERE tenant_id = ? AND status = 'open'",
					[tenantId],
				)
			).rows;
		const storedKey = async (requestId: string) =>
			governanceExecutionKey(
				(
					await fx.executor.query<{ execution_key: unknown }>(
						"SELECT execution_key FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
						[tenantId, requestId],
					)
				).rows,
				requestId,
			);
		const receipts = async (executionKey: string) =>
			(
				await fx.executor.query<{ kind: string }>(
					"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND execution_key = ?",
					[tenantId, executionKey],
				)
			).rows;
		const audits = async (executionKey: string) =>
			(
				await fx.executor.query<{ action: string }>(
					"SELECT action FROM folder_rolebook_audit WHERE idempotency_key = ?",
					[executionKey],
				)
			).rows;
		const consent = async (requestId: string) =>
			(
				await fx.executor.query<{ request_id: string; invalidation_reason: string | null }>(
					"SELECT request_id, invalidation_reason FROM gov_governance_owner_consent WHERE tenant_id = ? AND request_id = ?",
					[tenantId, requestId],
				)
			).rows;
		const resourceRef = async (resourceId: string) => {
			const row = (
				await fx.executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM folder_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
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
					"SELECT request_id FROM gov_governance_request WHERE tenant_id = ?",
					[tenantId],
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await fx.executor.query(
					"SELECT request_id FROM gov_governance_owner_consent WHERE tenant_id = ?",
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

		fx.setIdentity("gina", admin, { expiresAt: Date.now() + 3_600_000 });
		fx.setIdentity("helen", admin);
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
		const grantEffectStatements: EnrolledSqlStatement[] = [];
		const grantDriver = fx.driverDatabase;
		if (!grantDriver) throw new Error("missing bun driver database");
		const restoreGrantDriver = traceEnrolledThresholdApply(grantDriver, grantEffectStatements);
		try {
			expect(await ownerGovernance.apply(grantId)).toEqual({ status: "APPLIED" });
		} finally {
			restoreGrantDriver();
		}
		expect(
			enrolledThresholdFenceEvidence(
				grantEffectStatements,
				"folder_rolebook_idempotency",
				tenantId,
				false,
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
			{ kind: "leave", resource: { type: "folder", id: folderId }, idempotencyKey: "direct-leave" },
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
});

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

function traceEnrolledThresholdApply(
	database: object,
	statements: EnrolledSqlStatement[],
): () => void {
	const target = database as {
		prepare: (
			this: unknown,
			sql: string,
		) => {
			all: (this: unknown, ...values: unknown[]) => unknown;
		};
	};
	const prepare = target.prepare;
	target.prepare = function (this: unknown, sql: string) {
		const statement = prepare.call(this, sql);
		const text = typeof sql === "string" ? sql : String(sql);
		const recorded: EnrolledSqlStatement = { text, values: [] };
		statements.push(recorded);
		const all = statement.all;
		statement.all = function (this: unknown, ...values: unknown[]) {
			if (text.toLowerCase().includes("identity_projection")) recorded.values = values.slice();
			return Reflect.apply(all, this, values);
		};
		return statement;
	};
	return () => {
		target.prepare = prepare;
	};
}

test("delegated subtree composition uses current tenant-wide database evidence and rechecks the moved target", async () => {
	const fx = await setup("bun");
	try {
		const authority = sqliteHierarchyAuthorityOf(fx.facadeFor(fx.sharing));
		if (!authority) throw new Error("Missing hierarchy authority");
		const move = (
			subject: string,
			delegate: string,
			parent: string,
			fault?: "incomplete" | "stale",
		) =>
			withImmediateRetry(fx.executor, async (tx) => {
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
						command: { kind: "move", target: ref("document", "d1"), parent: ref("folder", parent) },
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
}, 60000);
