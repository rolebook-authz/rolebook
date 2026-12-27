/**
 * End-to-end inherited reads through the OWNING public Sharing APIs on real SQLite files, with
 * bun:sqlite and libSQL (parity with the PostgreSQL suite): a versioned Sharing instance over the
 * `main` policy store, first-party adapters behind the internal readiness gate, a catalog-registered,
 * enrolled and IN-7-activated tenant with a stored chain. `authorize` and `listAccessible` decide
 * inherited access at one read point; issuer, receipt, raw cap and quarantine are fenced.
 *
 * TEST SETUP NOTE: membership rows on enrolled scopes are inserted by direct SQL as fixture setup.
 * These suites own the READ side; the enrolled membership writers are built and owned by the
 * hierarchy-commands suites. Here the W3 mutation-sentinel cases assert only that an enrolled tenant
 * with no configured enrolled writer raises the typed `enrolled` refusal before any generic gate.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	captureAuthorizationDecisionMetadata,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
	type PolicyStore,
	policyDigest,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	getVersionedTransactionRuntime,
	hierarchyReadRuntime,
	hierarchyTypeGraph,
	inheritedEvidence,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority } from "../src/adapter.js";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import {
	createSqliteHierarchyStore,
	hierarchyControlTables,
	sqliteInheritedReadSession,
} from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withImmediateRetry,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";
import { createSqlitePolicyFence, getSqlitePolicyAuthority } from "../src/policy-store.js";
import { readAccessInTransaction, readQueryAccessBatchInTransaction } from "../src/reads.js";
import { APPLICATION_SCHEMA, hierarchyFamily } from "./support.js";

/**
 * Explicit settlement of an expected refusal. On the public default worker host an
 * `await expect(promise).rejects` of these calls stalled until the 30 s test timeout while the
 * same calls settle in milliseconds when awaited directly (logs c-worker-diag-1/-2). No Bun defect
 * is claimed without an independent minimal reproduction; the assertions are unchanged.
 */
const refusal = (promise: Promise<unknown>) =>
	promise.then(
		() => new Error("expected a refusal"),
		(error: unknown) => error,
	);
const TENANT = "t1";
const tables = hierarchyControlTables();
/**
 * The profile's REAL first-party bootstrap integrity provider (supplement §1) over the ordinary
 * `main.tenant_admin` table every test database creates. Static digest; the catalog proof runs in
 * each transaction.
 */
const BOOTSTRAP = createSqliteBootstrapIntegrity({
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
const user = (id: string) => ({ type: "user", id });
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: { actions: ["enroll"] },
		folder: { actions: ["read", "manage"] },
		document: { parent: "folder", actions: ["read", "manage"] },
	},
	roles: {
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_blocked: { scope: "folder", rules: [{ effect: "deny", permission: "document:read" }] },
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:manage" },
			],
		},
	},
});
const graph = hierarchyTypeGraph(policy.resources);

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

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function open(driver: "bun" | "libsql" | "worker", path: string) {
	if (driver === "worker") {
		// The public default worker host: the executor strict (complete-or-unavailable) pages use.
		const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
		return { executor, close: async () => executor.close() };
	}
	if (driver === "bun") {
		const executor = createBunSqliteExecutor(path);
		return { executor, close: () => executor.close() };
	}
	const client = createClient({ url: `file:${path}` });
	// The executor owns the client from here on; nothing else uses it.
	const libsql = createLibsqlExecutor(() => client);
	return { executor: libsql, close: () => libsql.close() };
}

const folderViewerAt = (subject: string) => [
	{
		subject: user(subject),
		role: "folder_viewer",
		scope: { resource: { type: "folder", id: "f0" }, appliesTo: "descendants" },
	},
];

/**
 * The GENERIC identity callback: a stale/remote directory. Dave holds a remote assignment the local
 * projection does not have. For enrolled inherited reads this callback never contributes.
 */
const remote = {
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): Promise<TenantPrincipal> {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "tenant", id: input.tenantId },
			assignments: input.subject.id === "dave" ? (folderViewerAt("dave") as never) : [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

async function setup(executor: ParameterizedSqliteExecutor, admin: Database) {
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const store = createSqlitePolicyStore({ executor });
	expect(await publish(store, policy)).toMatchObject({ status: "activated", generation: "1" });
	admin.run(`CREATE TABLE tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`);
	admin.run(
		"INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
		[TENANT],
	);
	// The complete local identity projection in the same database file (real machinery).
	admin.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	for (const id of ["owner", "alice", "bob", "carol", "dave", "erin", "frank"])
		admin.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, 1, 1, ?, '[]', '{}', NULL)`,
			[TENANT, id, JSON.stringify(id === "frank" ? folderViewerAt("frank") : [])],
		);
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	// Every local resolution the configured adapters perform (actor id), for once-per-snapshot proofs.
	const localCalls: string[] = [];
	const countedIdentity = {
		resolveQueryPrincipalInTransaction(
			input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
		) {
			localCalls.push(input.subject.id);
			return projection.identity.resolveQueryPrincipalInTransaction(input);
		},
	};
	const adapterFor = (type: "folder" | "document", configure = true) => {
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: hierarchyFamily(type).descriptor,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			fencePolicy: createSqlitePolicyFence(),
			// Strict pages prove the actor from the same local projection inside their snapshot.
			pageIdentity: { source: remote, resolver: projection.identity },
		});
		if (configure)
			configureSqliteAdapterHierarchyReads(adapter, {
				bootstrap: BOOTSTRAP,
				authorityEpoch: "epoch-1",
				configurationGeneration: "config-1",
				identity: countedIdentity,
			});
		return adapter;
	};
	const adapters = { folder: adapterFor("folder"), document: adapterFor("document") };
	const resources = {
		folder: {
			adapter: adapters.folder,
			memberRoles: { viewer: "folder_viewer", blocked: "folder_blocked" },
			ownershipRole: "folder_owner",
			actions: { read: "folder:read" },
			management: {
				members: "folder:manage",
				invitations: "folder:manage",
				ownership: "folder:manage",
			},
		},
		document: {
			adapter: adapters.document,
			memberRoles: { viewer: "document_viewer" },
			ownershipRole: "document_owner",
			actions: { read: "document:read" },
			management: {
				members: "document:manage",
				invitations: "document:manage",
				ownership: "document:manage",
			},
		},
	} as const;
	const versioned = (policyStore: PolicyStore) =>
		createVersionedSharing({
			definition: defineSharing({ policy, resources }),
			identity: remote,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			policyStore,
			refreshIntervalMs: 100,
			maxStalenessMs: 100,
		});
	const sharing = await versioned(store);
	for (const [type, id] of [
		["folder", "f0"],
		["folder", "f9"],
		["document", "d1"],
		["document", "d2"],
		["document", "d9"],
	] as const) {
		admin.run(
			`INSERT INTO ${type} (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
			[TENANT, id],
		);
		expect(
			await adapters[type].initializeResource({
				tenantId: TENANT,
				resourceId: id,
				owner: user("owner"),
				actor: user("owner"),
				occurredAt: new Date(),
			}),
		).toBe("applied");
	}
	const hierarchy = createSqliteHierarchyStore({
		resources: ["folder", "document"].map((t) => hierarchyFamily(t).descriptor),
		executor,
		policyStore: { tablePrefix: "rolebook" },
		bootstrap: BOOTSTRAP,
	});
	await hierarchy.enroll(graph, {
		tenantId: TENANT,
		authorityEpoch: "epoch-1",
		configurationGeneration: "config-1",
		policyGeneration: "1",
		tenantRolesRevision: "0",
		enrolledTypes: ["document", "folder"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	});
	const activation = {
		tenantId: TENANT,
		authorityEpoch: "epoch-1",
		policy,
		graph,
		inheritingTypes: ["document"],
		configurations: (type: string) =>
			type === "folder" || type === "document"
				? {
						memberRoles: resources[type].memberRoles,
						ownershipRole: resources[type].ownershipRole,
					}
				: undefined,
		relations: [
			{ resourceType: "document", sharingTablePrefix: "document" },
			{ resourceType: "folder", sharingTablePrefix: "folder" },
		],
		configurationGeneration: "config-1",
		expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
	};
	expect(await hierarchy.inventoryBatch(activation)).toMatchObject({ status: "complete" });
	const active = { authorityEpoch: "epoch-1", states: ["building"] as const };
	for (const [target, parent] of [
		[{ type: "folder", id: "f0" }, null],
		[{ type: "folder", id: "f9" }, null],
		[
			{ type: "document", id: "d1" },
			{ type: "folder", id: "f0" },
		],
		[
			{ type: "document", id: "d2" },
			{ type: "folder", id: "f0" },
		],
		[
			{ type: "document", id: "d9" },
			{ type: "folder", id: "f9" },
		],
	] as const)
		await hierarchy.structure(
			graph,
			TENANT,
			{ ...active, states: ["building"] },
			{ kind: "create", target, parent },
		);
	expect(await hierarchy.activate(activation)).toMatchObject({ status: "activated" });
	const member = (
		table: string,
		resource: string,
		subject: string,
		role: string,
		expires: number | null = null,
	) =>
		admin.run(
			`INSERT INTO ${table}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, 'user', ?, ?, 0, 'user', 'owner', ?)`,
			[TENANT, resource, subject, role, expires],
		);
	member("folder", "f0", "alice", "viewer");
	member("folder", "f0", "bob", "viewer", 946_684_800_000);
	member("document", "d1", "carol", "viewer");
	member("folder", "f0", "carol", "blocked");
	member("folder", "f9", "dave", "viewer");
	member("folder", "f0", "erin", "viewer", 4_070_908_800_000);
	return {
		store,
		sharing,
		versioned,
		projection,
		adapterFor,
		resources,
		adapters,
		hierarchy,
		localCalls,
		remote,
	};
}

const read = (id: string) => ({
	resource: { type: "document" as const, id },
	action: "read" as const,
});

/** A generic/remote identity that throws, answers ineligible or malformed, or disagrees. */
function hostileIdentity(onCall?: (tenantId: string, id: string) => Promise<void>) {
	const state = {
		mode: "throw" as "throw" | "ineligible" | "malformed" | "disagree" | "ok",
		calls: [] as string[],
	};
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}): Promise<TenantPrincipal> {
			state.calls.push(`${input.tenantId}:${input.subject.id}`);
			await onCall?.(input.tenantId, input.subject.id);
			if (state.mode === "throw") throw new Error("remote directory unavailable");
			if (state.mode === "malformed") return { eligible: "yes", subject: 42 } as never;
			return {
				eligible: state.mode !== "ineligible",
				subject: input.subject,
				tenantScope: { type: "tenant", id: input.tenantId },
				// "disagree": a remote ancestor deny the local projection does not hold.
				assignments:
					state.mode === "disagree"
						? [
								{
									subject: input.subject,
									role: "folder_blocked",
									scope: { resource: { type: "folder", id: "f0" }, appliesTo: "descendants" },
								} as never,
							]
						: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
		// Bracketed strict-page identity: recorded like every generic call; never reached for an
		// enrolled tenant (routing refuses first).
		async resolvePagePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}) {
			state.calls.push(`page:${input.tenantId}:${input.subject.id}`);
			throw new Error("remote directory unavailable");
		},
	};
	return { state, identity };
}

/** A flat (never enrolled) tenant with one owned root folder and the owner's local identity. */
async function flatTenant(
	admin: Database,
	adapter: { initializeResource: (input: never) => Promise<unknown> },
	tenantId: string,
) {
	admin.run(
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'owner', 1, 1, '[]', '[]', '{}', NULL)`,
		[tenantId],
	);
	// Its application-owned bootstrap row (a race test may enroll this tenant).
	admin.run(
		"INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
		[tenantId],
	);
	admin.run(
		"INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'p1', 'v1', 'private')",
		[tenantId],
	);
	expect(
		await adapter.initializeResource({
			tenantId,
			resourceId: "p1",
			owner: user("owner"),
			actor: user("owner"),
			occurredAt: new Date(),
		} as never),
	).toBe("applied");
	return { resource: { type: "folder" as const, id: "p1" }, action: "read" as const };
}

const UNAVAILABLE = { code: "CONSISTENCY_UNAVAILABLE", reason: "dependency_unavailable" };
const CORRUPT = { code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" };
const UNBOUND = { code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" };

type Rows = readonly SqlRow[];

/**
 * Strict inherited hydration in one checked transaction. `attempt` may run more than once on it;
 * `change` replaces the rows of the presence or the registry statement on their way back.
 */
async function strictHydration(
	ctx: Awaited<ReturnType<typeof setup>> & { readonly executor: ParameterizedSqliteExecutor },
) {
	const context = getSqliteAdapterAuthority(ctx.adapters.document);
	if (!context) throw new Error("context");
	const bridge = getVersionedTransactionRuntime(ctx.sharing);
	const authority = getSqlitePolicyAuthority(ctx.store);
	if (!authority) throw new Error("authority");
	const evaluatedAt = new Date().toISOString();
	const built = await withImmediateRetry(ctx.executor, async (tx) =>
		bridge.buildFromStoredState({
			...(await authority.readInTransaction(tx, TENANT)),
			tenantId: TENANT,
			evaluatedAt,
		}),
	);
	const hierarchy = hierarchyReadRuntime(built.runtime.access);
	if (!hierarchy) throw new Error("runtime");
	const counts = { application: 0, registry: 0 };
	const attempt = (
		tx: ParameterizedSqliteExecutor,
		resourceIds: readonly string[],
		change: (statement: "presence" | "registry", rows: Rows) => Rows = (_statement, rows) => rows,
	) => {
		counts.application = 0;
		counts.registry = 0;
		const recorded: ParameterizedSqliteExecutor = {
			...tx,
			async query<TRow extends SqlRow = SqlRow>(
				sql: string,
				values?: Parameters<ParameterizedSqliteExecutor["query"]>[1],
			) {
				const result = await tx.query<TRow>(sql, values);
				const changed = (statement: "presence" | "registry") => ({
					...result,
					rows: change(statement, result.rows) as readonly TRow[],
				});
				if (sql.includes(` FROM ${context.resourceTable} `)) {
					counts.application += 1;
					return counts.application === 1 ? changed("presence") : result;
				}
				if (/^SELECT sharing_table_prefix, resource_type\b.* WHERE profile_id = \S+$/.test(sql)) {
					counts.registry += 1;
					return changed("registry");
				}
				return result;
			},
		};
		return readQueryAccessBatchInTransaction(context, recorded, {
			tenantId: TENANT,
			resourceIds,
			principals: [user("alice")],
			evaluatedAt,
			hierarchy,
		});
	};
	return {
		counts,
		attempt,
		read: (ids: readonly string[], change?: Parameters<typeof attempt>[2]) =>
			withImmediateRetry(ctx.executor, (tx) => attempt(tx, ids, change)),
	};
}

describe.each(["bun", "libsql", "worker"] as const)(
	"inherited public reads on SQLite (%s)",
	(driver) => {
		async function withDatabase(
			work: (
				ctx: Awaited<ReturnType<typeof setup>> & {
					admin: Database;
					executor: ParameterizedSqliteExecutor;
				},
			) => Promise<void>,
		) {
			const directory = mkdtempSync(join(tmpdir(), "rolebook-public-reads-"));
			directories.push(directory);
			const path = join(directory, "db.sqlite");
			const admin = new Database(path);
			admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
			for (const statement of APPLICATION_SCHEMA) admin.run(statement);
			for (const type of ["folder", "document"]) {
				const family = hierarchyFamily(type);
				admin.run(family.schema);
				for (const migration of createResourceSharingMigrations(family.descriptor))
					admin.run(migration.sql);
			}
			const connection = open(driver, path);
			try {
				const context = await setup(connection.executor, admin);
				await work({ ...context, admin, executor: connection.executor });
			} finally {
				await connection.close();
				admin.close();
			}
		}

		test(
			"authorize and listAccessible decide inherited access at one read point",
			() =>
				withDatabase(async ({ sharing }) => {
					const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
					expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
					expect(await as("owner").authorize(read("d1"))).toMatchObject({ allowed: true });
					expect(await as("bob").authorize(read("d1"))).toMatchObject({ allowed: false });
					expect(await as("carol").authorize(read("d1"))).toMatchObject({ allowed: false });
					expect(await as("dave").authorize(read("d1"))).toMatchObject({ allowed: false });
					expect(await as("dave").authorize(read("d9"))).toMatchObject({ allowed: true });
					const listing = as("alice").listAccessible({
						type: "document",
						action: "read",
						limit: 10,
					});
					if (driver !== "worker") {
						// Strict pages exist only on the worker executor (existing capability boundary).
						expect(await refusal(listing)).toMatchObject({ reason: "capability_missing" });
						return;
					}
					const page = await listing;
					// Complete: both documents under f0, with no membership on either document.
					expect(page.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
				}),
			30_000,
		);

		test(
			"orphan classification: surviving link + deleted application row is corrupt on authorize/permissions; pages never list it",
			() =>
				withDatabase(async ({ admin, sharing }) => {
					const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
					// C1 out-of-band delete of d2's application row; its link survives.
					admin.run("DELETE FROM document WHERE workspace_id = ? AND id = 'd2'", [TENANT]);
					expect(
						admin
							.query(
								`SELECT 1 FROM main."${tables.link}" WHERE tenant_id = ? AND resource_type = 'document' AND resource_id = 'd2'`,
							)
							.all(TENANT),
					).toHaveLength(1);
					for (const actor of ["alice", "dave"])
						for (const attempt of [
							() => as(actor).authorize(read("d2")),
							() => as(actor).permissions({ resource: { type: "document", id: "d2" } }),
						])
							expect(await refusal(attempt())).toMatchObject({
								code: "HIERARCHY_UNAVAILABLE",
								reason: "corrupt",
							});
					expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
					expect(await as("alice").authorize(read("never-existed"))).toMatchObject({
						allowed: false,
					});
					if (driver === "worker") {
						// Page candidates are physical rows: the orphan is never listed or privacy-mapped.
						const page = await as("alice").listAccessible({
							type: "document",
							action: "read",
							limit: 10,
						});
						expect(page.resources.map((entry) => entry.resource.id)).toEqual(["d1"]);
					}
					// Both absent: the ordinary answer again.
					admin.run(
						`DELETE FROM main."${tables.link}" WHERE tenant_id = ? AND resource_type = 'document' AND resource_id = 'd2'`,
						[TENANT],
					);
					expect(await as("alice").authorize(read("d2"))).toMatchObject({ allowed: false });
				}),
			30_000,
		);

		test(
			"another issuer, raw cap, stale receipt and quarantine are unavailable (never flat)",
			() =>
				withDatabase(async ({ admin, executor, store, sharing, versioned }) => {
					const as = (instance: typeof sharing, id: string) =>
						instance.forTenant({ tenantId: TENANT, actor: user(id) });
					// Another qualified store in main with equal numbers is another issuer.
					await applyPolicyStoreMigrations(executor, { tablePrefix: "other" });
					const other = createSqlitePolicyStore({ executor, tablePrefix: "other" });
					expect(await publish(other, policy)).toMatchObject({
						status: "activated",
						generation: "1",
					});
					expect(
						await refusal(as(await versioned(other), "alice").authorize(read("d1"))),
					).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "policy_profile_mismatch",
					});
					const insert = admin.prepare(
						`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'f9', 'user', ?, 'viewer', 0, 'user', 'owner')`,
					);
					// 300 UNRELATED users on d9's chain are never selected: Dave's one grant decides. A
					// team row with Dave's id (blocked) must not match by cross product.
					for (let index = 0; index < 300; index += 1) insert.run(TENANT, `bulk${index}`);
					admin.run(
						`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'f9', 'team', 'dave', 'blocked', 0, 'user', 'owner')`,
						[TENANT],
					);
					expect(await as(sharing, "dave").authorize(read("d9"))).toMatchObject({
						allowed: true,
					});
					// The real cap is on EMITTED assignments: 256 local identity assignments + 1 live row.
					const many = Array.from({ length: 256 }, (_, index) => ({
						subject: user("gina"),
						role: "document_viewer",
						scope: { resource: { type: "document", id: `x${index}` }, appliesTo: "self" },
					}));
					admin.run(
						`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'gina', 1, 1, ?, '[]', '{}', NULL)`,
						[TENANT, JSON.stringify(many)],
					);
					admin.run(
						`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'f0', 'user', 'gina', 'viewer', 0, 'user', 'owner')`,
						[TENANT],
					);
					expect(await refusal(as(sharing, "gina").authorize(read("d1")))).toMatchObject({
						reason: "budget_exhausted",
					});
					// An unusable expiry on ANY selected row (a STRICT INTEGER beyond the Date range) refuses.
					admin.run(
						"UPDATE folder_rolebook_member SET expires_at = 9000000000000000 WHERE resource_id = 'f9' AND subject_type = 'user' AND subject_id = 'dave'",
					);
					expect(await refusal(as(sharing, "dave").authorize(read("d9")))).toMatchObject({
						reason: "corrupt",
					});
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
					expect(await publish(store, next)).toMatchObject({
						status: "activated",
						generation: "2",
					});
					expect(await refusal(as(sharing, "alice").authorize(read("d1")))).toMatchObject({
						reason: "policy_incompatible",
					});
					admin.run(
						`UPDATE ${tables.admission} SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row' WHERE tenant_id = ?`,
						[TENANT],
					);
					expect(await refusal(as(sharing, "alice").authorize(read("d2")))).toMatchObject({
						reason: "quarantined",
					});
					expect(() => captureAuthorizationDecisionMetadata({ schemaVersion: 2 })).toThrow();
				}),
			30_000,
		);
		test(
			"inherited authorize evaluates ONLY the complete local projection of the same transaction",
			() =>
				withDatabase(async ({ admin, sharing }) => {
					const as = (instance: typeof sharing, id: string) =>
						instance.forTenant({ tenantId: TENANT, actor: user(id) });
					expect(await as(sharing, "dave").authorize(read("d1"))).toMatchObject({ allowed: false });
					expect(await as(sharing, "frank").authorize(read("d1"))).toMatchObject({ allowed: true });
					admin.run("UPDATE identity_projection SET eligible = 0, revision = 2 WHERE id = 'alice'");
					expect(await as(sharing, "alice").authorize(read("d1"))).toMatchObject({
						allowed: false,
					});
					admin.run(
						"UPDATE identity_projection SET assignments = '[]', revision = 2 WHERE id = 'frank'",
					);
					expect(await as(sharing, "frank").authorize(read("d1"))).toMatchObject({
						allowed: false,
					});
				}),
			30_000,
		);
		test(
			"R1 pair on readAccessBatch / strict-page hydration: requested orphans fail closed; absent/absent ordinary; fences first",
			() =>
				withDatabase(async ({ admin, store, sharing, adapters, remote }) => {
					const bridge = getVersionedTransactionRuntime(sharing);
					const authority = getSqlitePolicyAuthority(store);
					if (!authority) throw new Error("authority");
					// The evaluating runtime, built on a separate bun connection to the same file.
					const builder = createBunSqliteExecutor(admin.filename);
					const built = await withImmediateRetry(builder, async (tx) =>
						bridge.buildFromStoredState({
							...(await authority.readInTransaction(tx, TENANT)),
							tenantId: TENANT,
							evaluatedAt: new Date().toISOString(),
						}),
					).finally(() => builder.close());
					const runtime = hierarchyReadRuntime(built.runtime.access);
					if (!runtime) throw new Error("runtime");
					const ids = async (promise: Promise<readonly { readonly resourceId: string }[]>) =>
						(await promise).map((state) => state.resourceId).sort();
					// Batch on the ordinary hosts; strict-page hydration of an ACCEPTED candidate on the
					// worker (strict pages exist only there) through the public page session seam.
					const requestRead = (requested: readonly string[], actor = "alice") =>
						driver === "worker"
							? (
									adapters.document.runConsistentPage as NonNullable<
										typeof adapters.document.runConsistentPage
									>
								)(
									{
										tenantId: TENANT,
										subject: user(actor),
										identity: remote,
										policyStore: store,
									} as never,
									(page) =>
										page.readAccessBatch({
											tenantId: TENANT,
											resourceIds: requested,
											requiredEligibleSubjects: [user(actor)],
											requestingPrincipals: [user(actor)],
											hierarchy: runtime,
										} as never),
								)
							: adapters.document.readAccessBatch({
									tenantId: TENANT,
									resourceIds: requested,
									requiredEligibleSubjects: [user(actor)],
									hierarchy: runtime,
								});
					expect(await ids(requestRead(["d1", "d2"]))).toEqual(["d1", "d2"]);
					if (driver !== "worker")
						expect(await ids(requestRead(["d1", "never-existed"]))).toEqual(["d1"]);
					else
						expect(await refusal(requestRead(["never-existed"]))).not.toMatchObject({
							code: "HIERARCHY_UNAVAILABLE",
						});
					// absent/present: application row deleted out of band, link kept;
					// present/absent: an application row with no link.
					admin.run("DELETE FROM document WHERE workspace_id = ? AND id = 'd2'", [TENANT]);
					admin.run(
						"INSERT INTO document (workspace_id, id, version, visibility) VALUES (?, 'd-unlinked', 'v1', 'private')",
						[TENANT],
					);
					for (const requested of [["d1", "d2"], ["d2"], ["d1", "d-unlinked"]])
						expect(await refusal(requestRead(requested))).toMatchObject({
							code: "HIERARCHY_UNAVAILABLE",
							reason: "corrupt",
						});
					expect(await ids(requestRead(["d1"]))).toEqual(["d1"]);
					// Identity precedence on absent/absent.
					admin.run(
						"UPDATE identity_projection SET eligible = 0, revision = 2 WHERE tenant_id = ? AND id = 'erin'",
						[TENANT],
					);
					expect(await ids(requestRead(["never-existed"], "erin"))).toEqual([]);
					if (driver !== "worker") {
						admin.run(
							`UPDATE identity_projection SET groups = '{"x":1}', revision = 3 WHERE tenant_id = ? AND id = 'frank'`,
							[TENANT],
						);
						expect(await refusal(requestRead(["never-existed"], "frank"))).toMatchObject({
							code: "HIERARCHY_UNAVAILABLE",
							reason: "identity_unavailable",
						});
					}
					// Tenant fences precede the absent/absent answer.
					admin.run(`UPDATE main."${tables.admission}" SET protocol_floor = 2`);
					expect(await refusal(requestRead(["never-existed"]))).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "protocol_floor",
					});
					admin.run(`UPDATE main."${tables.admission}" SET protocol_floor = 1`);
					admin.run("UPDATE tenant_admin SET incarnation = '2'");
					expect(await refusal(requestRead(["never-existed"]))).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "corrupt",
					});
					admin.run("UPDATE tenant_admin SET incarnation = '1'");
					expect(await ids(requestRead(["d1"]))).toEqual(["d1"]);
				}),
			60_000,
		);
		test(
			"read-point labels: separate transactions under one frozen clock differ; one batch shares one",
			() =>
				withDatabase(async ({ executor, store, sharing, projection }) => {
					if (driver === "worker") return; // ordinary adapter transactions only
					const bridge = getVersionedTransactionRuntime(sharing);
					const authority = getSqlitePolicyAuthority(store);
					if (!authority) throw new Error("authority");
					const built = await withImmediateRetry(executor, async (tx) =>
						bridge.buildFromStoredState({
							...(await authority.readInTransaction(tx, TENANT)),
							tenantId: TENANT,
							evaluatedAt: new Date().toISOString(),
						}),
					);
					const runtime = hierarchyReadRuntime(built.runtime.access);
					if (!runtime) throw new Error("runtime");
					const frozen = new Date("2026-11-13T12:00:00.000Z");
					const adapter = createSqliteSharingAdapter({
						executor,
						resource: hierarchyFamily("document").descriptor,
						lockEligibleSubjects: projection.lockEligibleSubjects,
						clock: { now: () => frozen },
					});
					configureSqliteAdapterHierarchyReads(adapter, {
						bootstrap: BOOTSTRAP,
						authorityEpoch: "epoch-1",
						configurationGeneration: "config-1",
						identity: projection.identity,
					});
					const single = async () => {
						const snapshot = await adapter.readAccess({
							tenantId: TENANT,
							resourceId: "d1",
							requiredEligibleSubjects: [user("alice")],
							hierarchy: runtime,
						});
						const evidence = snapshot && inheritedEvidence(snapshot);
						if (!evidence) throw new Error("no inherited evidence");
						return evidence.metadata;
					};
					const first = await single();
					const second = await single();
					// Same frozen instant, separate transactions: distinct opaque labels (never a clock id).
					expect(first.evaluatedAt).toBe(second.evaluatedAt);
					expect(first.consistency).toMatchObject({ mode: "consistentLocalSnapshot" });
					const label = (metadata: typeof first) =>
						metadata.consistency.mode === "consistentLocalSnapshot"
							? metadata.consistency.snapshotId
							: "";
					expect(label(first)).not.toBe(label(second));
					expect(label(first)).not.toContain(first.evaluatedAt);
					// One batch transaction: every item shares one label and one captured instant.
					const batch = await adapter.readAccessBatch({
						tenantId: TENANT,
						resourceIds: ["d1", "d2"],
						requiredEligibleSubjects: [user("alice")],
						hierarchy: runtime,
					});
					const metadata = batch.map((snapshot) => inheritedEvidence(snapshot)?.metadata);
					expect(metadata).toHaveLength(2);
					expect(new Set(metadata.map((item) => item && label(item))).size).toBe(1);
					expect(new Set(metadata.map((item) => item?.evaluatedAt)).size).toBe(1);
					expect(label(metadata[0] as typeof first)).not.toBe(label(first));
				}),
			30_000,
		);
		test(
			"inherited reads are entered with the raw actor: generic identity never gates, denies or falls back",
			() =>
				withDatabase(async ({ admin, store, resources, localCalls }) => {
					const hostile = hostileIdentity();
					const sharing = await createVersionedSharing({
						definition: defineSharing({ policy, resources }),
						identity: hostile.identity,
						invitationTokens: createHmacInvitationTokens(invitationKey),
						policyStore: store,
					});
					const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
					const page = async (id: string) => {
						const listing = as(id).listAccessible({ type: "document", action: "read", limit: 10 });
						if (driver !== "worker") {
							expect(await refusal(listing)).toMatchObject({ reason: "capability_missing" });
							return undefined;
						}
						return (await listing).resources.map((entry) => entry.resource.id).sort();
					};
					for (const mode of ["throw", "ineligible", "malformed", "disagree"] as const) {
						hostile.state.mode = mode;
						expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
						expect(await as("frank").authorize(read("d1"))).toMatchObject({ allowed: true });
						expect(await as("dave").authorize(read("d1"))).toMatchObject({ allowed: false });
						expect(
							await as("alice").permissions({ resource: { type: "document", id: "d1" } }),
						).toMatchObject({ ok: true });
						const ids = await page("alice");
						if (driver === "worker") expect(ids).toEqual(["d1", "d2"]);
					}
					expect(hostile.state.calls).toEqual([]);
					// One local resolution per authoritative snapshot and configuration.
					localCalls.length = 0;
					await as("alice").authorize(read("d1"));
					expect(localCalls).toEqual(["alice"]);
					localCalls.length = 0;
					await as("alice").permissions({ resource: { type: "document", id: "d1" } });
					expect(localCalls).toEqual(["alice"]);
					if (driver === "worker") {
						localCalls.length = 0;
						await page("alice");
						expect(localCalls).toEqual(["alice"]);
					}
					// Missing local evidence: the exact closed reason, never a generic answer.
					hostile.state.mode = "ok";
					admin.run("DELETE FROM identity_projection WHERE tenant_id = ? AND id = 'alice'", [
						TENANT,
					]);
					const attempts = [
						() => as("alice").authorize(read("d1")),
						() => as("alice").permissions({ resource: { type: "document", id: "d1" } }),
						...(driver === "worker"
							? [() => as("alice").listAccessible({ type: "document", action: "read", limit: 10 })]
							: []),
					];
					for (const attempt of attempts)
						expect(await refusal(attempt())).toMatchObject({
							code: "HIERARCHY_UNAVAILABLE",
							reason: "identity_unavailable",
						});
					// Structurally malformed local evidence (groups not a list): the same closed reason.
					admin.run(
						`UPDATE identity_projection SET groups = '{"team": 1}', revision = 3 WHERE tenant_id = ? AND id = 'frank'`,
						[TENANT],
					);
					expect(await refusal(as("frank").authorize(read("d1")))).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "identity_unavailable",
					});
					// A well-formed locally ineligible actor at a VALID read point: the closed denial.
					admin.run(
						"UPDATE identity_projection SET eligible = 0, revision = 2 WHERE tenant_id = ? AND id = 'erin'",
						[TENANT],
					);
					expect(await as("erin").authorize(read("d1"))).toMatchObject({
						allowed: false,
						code: "NOT_FOUND_OR_DENIED",
					});
					expect(hostile.state.calls).toEqual([]);
				}),
			30_000,
		);
		test(
			"tenant unavailability precedes local ineligibility: quarantined, building, other issuer, stale receipt",
			() =>
				withDatabase(async ({ admin, executor, store, resources, localCalls }) => {
					const hostile = hostileIdentity();
					hostile.state.mode = "ineligible";
					const build = (policyStore: PolicyStore) =>
						createVersionedSharing({
							definition: defineSharing({ policy, resources }),
							identity: hostile.identity,
							invitationTokens: createHmacInvitationTokens(invitationKey),
							policyStore,
						});
					const sharing = await build(store);
					admin.run(
						"UPDATE identity_projection SET eligible = 0, revision = 2 WHERE tenant_id = ? AND id = 'erin'",
						[TENANT],
					);
					const expectUnavailable = async (instance: typeof sharing, reason: string) => {
						const erin = instance.forTenant({ tenantId: TENANT, actor: user("erin") });
						localCalls.length = 0;
						const attempts = [
							() => erin.authorize(read("d1")),
							() => erin.permissions({ resource: { type: "document", id: "d1" } }),
							...(driver === "worker"
								? [() => erin.listAccessible({ type: "document", action: "read", limit: 10 })]
								: []),
						];
						for (const attempt of attempts)
							expect(await refusal(attempt())).toMatchObject({
								code: "HIERARCHY_UNAVAILABLE",
								reason,
							});
						// Refused before any local identity was resolved.
						expect(localCalls).toEqual([]);
					};
					admin.run(
						`UPDATE ${tables.admission} SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row' WHERE tenant_id = ?`,
						[TENANT],
					);
					await expectUnavailable(sharing, "quarantined");
					admin.run(
						`UPDATE ${tables.admission} SET state = 'building', resumes_state = NULL, quarantine_reason = NULL WHERE tenant_id = ?`,
						[TENANT],
					);
					await expectUnavailable(sharing, "building");
					admin.run(`UPDATE ${tables.admission} SET state = 'active' WHERE tenant_id = ?`, [
						TENANT,
					]);
					await applyPolicyStoreMigrations(executor, { tablePrefix: "other" });
					const other = createSqlitePolicyStore({ executor, tablePrefix: "other" });
					expect(await publish(other, policy)).toMatchObject({ status: "activated" });
					await expectUnavailable(await build(other), "policy_profile_mismatch");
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
					expect(await publish(store, next)).toMatchObject({
						status: "activated",
						generation: "2",
					});
					await expectUnavailable(sharing, "policy_incompatible");
					expect(hostile.state.calls).toEqual([]);
				}),
			30_000,
		);
		test(
			"an inherited batch reads all principal generations of a target in one statement",
			() =>
				withDatabase(async ({ admin, executor, store, sharing, projection }) => {
					if (driver === "worker") return; // ordinary adapter transactions only
					const bridge = getVersionedTransactionRuntime(sharing);
					const authority = getSqlitePolicyAuthority(store);
					if (!authority) throw new Error("authority");
					const built = await withImmediateRetry(executor, async (tx) =>
						bridge.buildFromStoredState({
							...(await authority.readInTransaction(tx, TENANT)),
							tenantId: TENANT,
							evaluatedAt: new Date().toISOString(),
						}),
					);
					const runtime = hierarchyReadRuntime(built.runtime.access);
					if (!runtime) throw new Error("runtime");
					let selects = 0;
					const counting = (inner: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor => ({
						query(sql, values) {
							if (sql.includes(tables.principalGeneration)) selects += 1;
							return inner.query(sql, values);
						},
						transaction: (options, operation) =>
							inner.transaction(options, (tx) => operation(counting(tx))),
					});
					const adapter = createSqliteSharingAdapter({
						executor: counting(executor),
						resource: hierarchyFamily("document").descriptor,
						lockEligibleSubjects: projection.lockEligibleSubjects,
					});
					configureSqliteAdapterHierarchyReads(adapter, {
						bootstrap: BOOTSTRAP,
						authorityEpoch: "epoch-1",
						configurationGeneration: "config-1",
						identity: projection.identity,
					});
					// 200 documents under f0, stored exactly as d1 is.
					const targets = Array.from({ length: 200 }, (_, index) => `bulk${index}`);
					const copy = (table: string, column: string, where: string) => {
						const columns = (
							admin.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]
						).map(({ name }) => name);
						const selected = columns.map((name) =>
							name === column
								? "?"
								: name === "incarnation_id"
									? "lower(hex(randomblob(16)))"
									: `"${name}"`,
						);
						return admin.prepare(
							`INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join(", ")}) SELECT ${selected.join(", ")} FROM "${table}" WHERE ${where} AND "${column}" = 'd1'`,
						);
					};
					const copies = [
						copy("document", "id", `workspace_id = '${TENANT}'`),
						copy("document_rolebook_owner", "resource_id", `tenant_id = '${TENANT}'`),
						copy(
							tables.link,
							"resource_id",
							`tenant_id = '${TENANT}' AND resource_type = 'document'`,
						),
					];
					admin.transaction(() => {
						for (const id of targets) for (const statement of copies) statement.run(id);
					})();
					// Only the last group holds a grant, on the shared folder.
					const groups = Array.from({ length: 64 }, (_, index) => ({
						type: "team",
						id: `g${index}`,
					}));
					for (const [id, list] of [
						["solo", []],
						["grouped", groups],
					] as const)
						admin.run(
							`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, 1, 1, '[]', ?, '{}', NULL)`,
							[TENANT, id, JSON.stringify(list)],
						);
					admin.run(
						`INSERT INTO folder_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'f0', 'team', 'g63', 'viewer', 0, 'user', 'owner')`,
						[TENANT],
					);
					const generation = admin.prepare(
						`INSERT INTO main."${tables.principalGeneration}" (tenant_id, subject_type, subject_id, generation) VALUES (?, ?, ?, ?)`,
					);
					generation.run(TENANT, "user", "solo", 2);
					generation.run(TENANT, "user", "grouped", 3);
					// Same ID, another subject type: never the actor's generation.
					generation.run(TENANT, "team", "grouped", 99);
					// Even groups only; an odd group has no row.
					for (let index = 0; index < 64; index += 2)
						generation.run(TENANT, "team", `g${index}`, index + 10);
					const expected = {
						solo: [{ type: "user", id: "solo", generation: "2" }],
						grouped: [
							{ type: "user", id: "grouped", generation: "3" },
							...groups.map((group, index) => ({
								...group,
								generation: index % 2 === 0 ? String(index + 10) : "0",
							})),
						],
					};
					const counts: Record<string, number> = {};
					for (const actor of ["solo", "grouped"] as const)
						for (const size of [1, 200]) {
							const requested = targets.slice(0, size);
							selects = 0;
							const batch = await adapter.readAccessBatch({
								tenantId: TENANT,
								resourceIds: requested,
								requiredEligibleSubjects: [user(actor)],
								hierarchy: runtime,
							});
							counts[`${actor}:${size}`] = selects;
							expect(batch.map((snapshot) => snapshot.resourceId).sort()).toEqual(
								requested.toSorted(),
							);
							for (const snapshot of batch) {
								expect(
									inheritedEvidence(snapshot)?.metadata.hierarchy.principalGenerations,
								).toEqual(expected[actor]);
							}
						}
					for (const id of [targets[0], targets[199]] as string[]) {
						const as = (actor: string) =>
							sharing.forTenant({ tenantId: TENANT, actor: user(actor) }).authorize(read(id));
						expect(await as("solo")).toMatchObject({ allowed: false });
						expect(await as("grouped")).toMatchObject({ allowed: true });
					}
					// An ineligible actor has no principals, so nothing is looked up.
					admin.run(
						"UPDATE identity_projection SET eligible = 0, revision = 2 WHERE tenant_id = ? AND id = 'solo'",
						[TENANT],
					);
					selects = 0;
					expect(
						await adapter.readAccessBatch({
							tenantId: TENANT,
							resourceIds: targets,
							requiredEligibleSubjects: [user("solo")],
							hierarchy: runtime,
						}),
					).toEqual([]);
					expect(selects).toBe(0);
					expect(counts).toEqual({
						"solo:1": 1,
						"solo:200": 200,
						"grouped:1": 1,
						"grouped:200": 200,
					});
				}),
			60_000,
		);
		test(
			"enrolled tenant on an adapter without the internal read configuration: unavailable before generic identity",
			() =>
				withDatabase(async ({ store, resources, adapterFor }) => {
					const hostile = hostileIdentity();
					const unconfigured = {
						folder: { ...resources.folder, adapter: adapterFor("folder", false) },
						document: { ...resources.document, adapter: adapterFor("document", false) },
					};
					for (const mode of ["throw", "ineligible", "ok"] as const) {
						hostile.state.mode = mode;
						const sharing = await createVersionedSharing({
							definition: defineSharing({ policy, resources: unconfigured }),
							identity: hostile.identity,
							invitationTokens: createHmacInvitationTokens(invitationKey),
							policyStore: store,
						});
						const alice = sharing.forTenant({ tenantId: TENANT, actor: user("alice") });
						const attempts = [
							() => alice.authorize(read("d1")),
							() => alice.permissions({ resource: { type: "document", id: "d1" } }),
							// Bracketed page identity (the attested source is another object): routed first.
							...(driver === "worker"
								? [() => alice.listAccessible({ type: "document", action: "read", limit: 10 })]
								: []),
						];
						for (const attempt of attempts)
							expect(await refusal(attempt())).toMatchObject({
								code: "HIERARCHY_UNAVAILABLE",
								reason: "enrolled",
							});
					}
					expect(hostile.state.calls).toEqual([]);
				}),
			30_000,
		);
		test(
			"strict-page bracket capability: static precondition precedes routing only on unconfigured adapters",
			() =>
				withDatabase(async ({ store, resources, adapterFor }) => {
					// Strict pages exist only on the worker executor (existing capability boundary).
					if (driver !== "worker") return;
					const calls: string[] = [];
					const generic = {
						async resolvePrincipal(input: { readonly tenantId: string }): Promise<TenantPrincipal> {
							calls.push(`generic:${input.tenantId}`);
							throw new Error("remote directory unavailable");
						},
						async matchesInvitationRecipient() {
							return false;
						},
					};
					// Absent and non-callable bracket methods; a callable hostile one records its calls.
					const absent = { ...generic };
					const nonFunction = { ...generic, resolvePagePrincipal: "not a function" };
					const hostile = hostileIdentity();
					hostile.state.mode = "throw";
					const build = (identity: unknown, configured: boolean) =>
						createVersionedSharing({
							definition: defineSharing({
								policy,
								resources: {
									folder: { ...resources.folder, adapter: adapterFor("folder", configured) },
									document: {
										...resources.document,
										adapter: adapterFor("document", configured),
									},
								},
							}),
							identity: identity as never,
							invitationTokens: createHmacInvitationTokens(invitationKey),
							policyStore: store,
						});
					const page = (sharing: Awaited<ReturnType<typeof build>>, tenantId: string) =>
						sharing
							.forTenant({ tenantId, actor: user("alice") })
							.listAccessible({ type: "document", action: "read", limit: 10 });
					// Row 1: a CONFIGURED adapter proves identity in its snapshot and never reads the
					// generic bracket method: absent, non-callable and hostile providers are ignored.
					for (const identity of [absent, nonFunction, hostile.identity]) {
						const result = await page(await build(identity, true), TENANT);
						expect(result.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
					}
					// Row 2: UNCONFIGURED + callable hostile provider on the enrolled tenant: routed
					// first, typed HIERARCHY_UNAVAILABLE(enrolled), zero provider calls.
					expect(await refusal(page(await build(hostile.identity, false), TENANT))).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "enrolled",
					});
					expect(hostile.state.calls).toEqual([]);
					// Row 3: UNCONFIGURED + missing/non-function provider on the ENROLLED tenant: the
					// accepted static, no-I/O generic-bracket capability precondition answers the legacy
					// refusal before routing (routing this tenant always answers `enrolled`, row 2, so
					// this exact legacy reason proves no route query ran).
					for (const identity of [absent, nonFunction])
						expect(await refusal(page(await build(identity, false), TENANT))).toMatchObject({
							code: "ACCESS_LISTING_UNAVAILABLE",
							reason: "identity_evidence_missing",
						});
					// Row 4: a flat tenant gets the same static refusal on the unconfigured adapter.
					for (const identity of [absent, nonFunction])
						expect(await refusal(page(await build(identity, false), "t2"))).toMatchObject({
							code: "ACCESS_LISTING_UNAVAILABLE",
							reason: "identity_evidence_missing",
						});
					expect(calls).toEqual([]);
					expect(hostile.state.calls).toEqual([]);
				}),
			30_000,
		);
		test(
			"flat tenants keep the generic route; enrollment between routing and the flat read is refused",
			() =>
				withDatabase(async ({ admin, store, resources, adapters, hierarchy }) => {
					const FLAT = "t2";
					let enrollOnCall = false;
					const hostile = hostileIdentity(async (tenantId) => {
						// After the adapter proved the tenant flat and before the flat read: enroll it.
						if (!enrollOnCall || tenantId !== FLAT) return;
						enrollOnCall = false;
						await hierarchy.enroll(graph, {
							tenantId: FLAT,
							authorityEpoch: "epoch-1",
							configurationGeneration: "config-1",
							policyGeneration: "1",
							tenantRolesRevision: "0",
							enrolledTypes: ["document", "folder"],
							bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
						});
					});
					const sharing = await createVersionedSharing({
						definition: defineSharing({ policy, resources }),
						identity: hostile.identity,
						invitationTokens: createHmacInvitationTokens(invitationKey),
						policyStore: store,
					});
					const flatRead = await flatTenant(admin, adapters.folder as never, FLAT);
					const owner = sharing.forTenant({ tenantId: FLAT, actor: user("owner") });
					hostile.state.mode = "ok";
					expect(await owner.authorize(flatRead)).toMatchObject({ allowed: true });
					hostile.state.mode = "ineligible";
					expect(await owner.authorize(flatRead)).toMatchObject({
						allowed: false,
						code: "NOT_FOUND_OR_DENIED",
					});
					hostile.state.mode = "throw";
					expect(await refusal(owner.authorize(flatRead))).toMatchObject({
						message: "remote directory unavailable",
					});
					expect(hostile.state.calls).toEqual([`${FLAT}:owner`, `${FLAT}:owner`, `${FLAT}:owner`]);
					hostile.state.mode = "ok";
					enrollOnCall = true;
					expect(await refusal(owner.authorize(flatRead))).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "enrolled",
					});
				}),
			30_000,
		);
		test(
			"local identity resolutions are scoped per transaction AND configuration (no cross-adapter borrowing)",
			() =>
				withDatabase(async ({ executor, store, sharing, projection }) => {
					if (driver === "worker") return; // ordinary adapter transactions only
					const bridge = getVersionedTransactionRuntime(sharing);
					const authority = getSqlitePolicyAuthority(store);
					if (!authority) throw new Error("authority");
					const calls = { a: 0, b: 0 };
					const resolverA = {
						resolveQueryPrincipalInTransaction(
							input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
						) {
							calls.a += 1;
							return projection.identity.resolveQueryPrincipalInTransaction(input);
						},
					};
					const resolverB = {
						async resolveQueryPrincipalInTransaction(
							input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
						) {
							calls.b += 1;
							const raw = await projection.identity.resolveQueryPrincipalInTransaction(input);
							const team = { type: "team", id: "b-team" };
							const facts = raw.principal.authorizationFacts ?? [];
							return {
								...raw,
								principal: {
									...raw.principal,
									groups: [team],
									authorizationFacts: [
										...facts,
										...facts.map((fact) => ({ ...fact, group: team })),
									],
								},
								revisions: raw.revisions.map((item) => ({ ...item, revision: "99" })),
							};
						},
					};
					const contextWith = (identity: typeof resolverA) => {
						const adapter = createSqliteSharingAdapter({
							executor,
							resource: hierarchyFamily("document").descriptor,
							lockEligibleSubjects: projection.lockEligibleSubjects,
						});
						configureSqliteAdapterHierarchyReads(adapter, {
							bootstrap: BOOTSTRAP,
							authorityEpoch: "epoch-1",
							configurationGeneration: "config-1",
							identity,
						});
						const context = getSqliteAdapterAuthority(adapter);
						if (!context) throw new Error("context");
						return context;
					};
					const a = contextWith(resolverA);
					const b = contextWith(resolverB as typeof resolverA);
					const at = Date.now();
					const snapshots = await withImmediateRetry(executor, async (tx) => {
						const built = bridge.buildFromStoredState({
							...(await authority.readInTransaction(tx, TENANT)),
							tenantId: TENANT,
							evaluatedAt: new Date(at).toISOString(),
						});
						const hierarchyRuntime = hierarchyReadRuntime(built.runtime.access);
						if (!hierarchyRuntime) throw new Error("runtime");
						const input = {
							tenantId: TENANT,
							resourceId: "d1",
							requiredEligibleSubjects: [user("alice")],
							hierarchy: hierarchyRuntime,
						};
						// Same transaction, same actor, same read instant, two configurations.
						return [
							await readAccessInTransaction(a, tx, input, at),
							await readAccessInTransaction(b, tx, input, at),
							await readAccessInTransaction(a, tx, input, at),
						];
					});
					const evidence = snapshots.map((snapshot) =>
						snapshot ? inheritedEvidence(snapshot) : undefined,
					);
					expect(evidence[0]?.readPoint.evaluatedAt).toBe(evidence[1]?.readPoint.evaluatedAt);
					expect(evidence[0]?.principal.groups ?? []).toEqual([]);
					expect(evidence[1]?.principal.groups).toEqual([{ type: "team", id: "b-team" }]);
					const identityRevision = (index: number) =>
						evidence[index]?.metadata.revisions.find((item) => item.domain === "identityProjection")
							?.revision;
					expect(identityRevision(0)).toBe("1");
					expect(identityRevision(1)).toBe("99");
					expect(evidence[2]?.principal.groups ?? []).toEqual([]);
					expect(calls).toEqual({ a: 1, b: 1 });
				}),
			30_000,
		);
		test(
			"a hostile generic eligibility callback never vetoes inherited reads; flat reads keep it",
			() =>
				withDatabase(async ({ admin, executor, store, resources, projection, adapters }) => {
					let mode: "false" | "throw" = "false";
					const generic: string[] = [];
					const hostileLock = async (input: { readonly tenantId: string }) => {
						generic.push(input.tenantId);
						if (mode === "throw") throw new Error("generic eligibility unavailable");
						return false as const;
					};
					const hostileRead = async (input: { readonly tenantId: string }) => {
						generic.push(`page:${input.tenantId}`);
						if (mode === "throw") throw new Error("generic eligibility unavailable");
						return { eligible: false as const, expiryDependencies: [] };
					};
					const hostileAdapter = (type: "folder" | "document") => {
						const adapter = createSqliteSharingAdapter({
							executor,
							resource: hierarchyFamily(type).descriptor,
							lockEligibleSubjects: hostileLock as never,
							readEligibleSubjects: hostileRead as never,
							fencePolicy: createSqlitePolicyFence(),
							pageIdentity: { source: remote, resolver: projection.identity },
						});
						configureSqliteAdapterHierarchyReads(adapter, {
							bootstrap: BOOTSTRAP,
							authorityEpoch: "epoch-1",
							configurationGeneration: "config-1",
							identity: projection.identity,
						});
						return adapter;
					};
					const sharing = await createVersionedSharing({
						definition: defineSharing({
							policy,
							resources: {
								folder: { ...resources.folder, adapter: hostileAdapter("folder") },
								document: { ...resources.document, adapter: hostileAdapter("document") },
							},
						}),
						identity: remote,
						invitationTokens: createHmacInvitationTokens(invitationKey),
						policyStore: store,
					});
					const alice = sharing.forTenant({ tenantId: TENANT, actor: user("alice") });
					for (const current of ["false", "throw"] as const) {
						mode = current;
						expect(await alice.authorize(read("d1"))).toMatchObject({ allowed: true });
						expect(
							await alice.permissions({ resource: { type: "document", id: "d1" } }),
						).toMatchObject({ ok: true });
						if (driver === "worker") {
							const page = await alice.listAccessible({
								type: "document",
								action: "read",
								limit: 10,
							});
							expect(page.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
						}
					}
					expect(generic).toEqual([]);
					// A flat tenant keeps it: false denies, a throw propagates.
					const FLAT = "t2";
					const flatRead = await flatTenant(admin, adapters.folder as never, FLAT);
					const owner = sharing.forTenant({ tenantId: FLAT, actor: user("owner") });
					mode = "false";
					expect(await owner.authorize(flatRead)).toMatchObject({
						allowed: false,
						code: "NOT_FOUND_OR_DENIED",
					});
					mode = "throw";
					expect(await refusal(owner.authorize(flatRead))).toMatchObject({
						message: "generic eligibility unavailable",
					});
					expect(generic).toEqual([FLAT, FLAT]);
				}),
			30_000,
		);
		test(
			"strict inherited hydration reads physical existence and the family registry once for 200 targets",
			() =>
				withDatabase(async (context) => {
					if (driver === "worker") return; // ordinary adapter transactions only
					const { admin } = context;
					const ids = Array.from(
						{ length: 200 },
						(_, index) => `k${String(199 - index).padStart(3, "0")}`,
					);
					for (const [index, id] of ids.entries()) {
						admin.run(
							"INSERT INTO document (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
							[TENANT, id],
						);
						admin.run(
							"INSERT INTO document_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES (?, ?, 'user', 'owner', 0, 'user', 'owner')",
							[TENANT, id],
						);
						admin.run(
							`INSERT INTO ${tables.link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES (?, 'document', ?, 'folder', ?, 0, 1)`,
							[TENANT, id, index % 2 === 0 ? "f0" : "f9"],
						);
					}
					const { counts, read: hydrate } = await strictHydration(context);
					const states = await hydrate(ids);
					// The presence read and the final hydration; one read per target would make 201 and 200.
					expect(counts).toEqual({ application: 2, registry: 1 });
					expect(states.map((state) => state.resourceId)).toEqual(ids);
					// Reuse carries nothing from one target to the next: chains, owners and scopes stay per target.
					for (const [index, state] of states.entries()) {
						const folder = index % 2 === 0 ? "f0" : "f9";
						const evidence = inheritedEvidence(state);
						expect(state.resource.ancestors).toEqual([{ type: "folder", id: folder }]);
						expect(state.ownership.subject).toEqual(user("owner"));
						expect(evidence?.metadata.hierarchy.links.map((link) => link.id)).toEqual([
							state.resourceId,
							folder,
						]);
						expect(evidence?.snapshot.memberships.map((item) => item.scope.id)).toEqual(
							folder === "f0" ? ["f0"] : [],
						);
					}
					await hydrate(["d1"]);
					expect(counts).toEqual({ application: 2, registry: 1 });
				}),
			30_000,
		);
		test(
			"strict inherited hydration keeps absent, orphan and foreign-tenant outcomes with one presence read",
			() =>
				withDatabase(async (context) => {
					if (driver === "worker") return; // ordinary adapter transactions only
					const { admin } = context;
					const { counts, read: hydrate } = await strictHydration(context);
					expect((await hydrate(["d2", "d9", "d1"])).map((state) => state.resourceId)).toEqual([
						"d2",
						"d9",
						"d1",
					]);
					expect(counts).toEqual({ application: 2, registry: 1 });
					// Absent on both sides is an ordinary miss, so the final hydration refuses the page. The same
					// ID in another tenant does not make it present.
					admin.run(
						"INSERT INTO document (workspace_id, id, version, visibility) VALUES ('t2', 'never', 'v1', 'private')",
					);
					for (const ids of [
						["d1", "never", "d2"],
						["never", "also-never"],
					]) {
						expect(await refusal(hydrate(ids))).toMatchObject(UNAVAILABLE);
						expect(counts.application).toBe(2);
					}
					// Physical row without a link, and a link without its physical row.
					admin.run(
						"INSERT INTO document (workspace_id, id, version, visibility) VALUES (?, 'd-unlinked', 'v1', 'private')",
						[TENANT],
					);
					admin.run("DELETE FROM document WHERE workspace_id = ? AND id = 'd2'", [TENANT]);
					for (const orphan of ["d-unlinked", "d2"])
						for (const ids of [[orphan], ["d1", "never", orphan, "d9"]]) {
							expect(await refusal(hydrate(ids))).toMatchObject(CORRUPT);
							expect(counts.application).toBe(1);
						}
				}),
			30_000,
		);
		test(
			"strict inherited hydration fails closed on presence evidence it did not ask for",
			() =>
				withDatabase(async (context) => {
					if (driver === "worker") return; // ordinary adapter transactions only

					const { counts, read: hydrate } = await strictHydration(context);
					const faults: Record<string, (rows: Rows) => Rows> = {
						duplicate: (rows) => [...rows, { ...rows[0] }],
						"foreign tenant": (rows) => rows.map((row) => ({ ...row, tenant_id: "T1" })),
						"unrequested ID": (rows) => [...rows, { ...rows[0], resource_id: "d9" }],
						"case-folded ID": (rows) => rows.map((row) => ({ ...row, resource_id: "D1" })),
						"non-string ID": (rows) => [...rows, { ...rows[0], resource_id: 1 }],
					};
					for (const fault of Object.values(faults)) {
						const outcome = await refusal(
							hydrate(["d1", "d2"], (statement, rows) =>
								statement === "presence" ? fault(rows) : rows,
							),
						);
						expect(outcome).toMatchObject(UNAVAILABLE);
						// Refused at the presence read, before the final hydration.
						expect(counts.application).toBe(1);
					}
					// A presence answer that omits a linked target is the orphan-link corruption.
					expect(
						await refusal(
							hydrate(["d1", "d2"], (statement, rows) =>
								statement === "presence" ? rows.filter((row) => row.resource_id !== "d2") : rows,
							),
						),
					).toMatchObject(CORRUPT);
					expect(await hydrate(["d1", "d2"])).toHaveLength(2);
				}),
			30_000,
		);
		test(
			"a strict inherited attempt never reuses the family registry of an earlier attempt",
			() =>
				withDatabase(async (context) => {
					if (driver === "worker") return; // ordinary adapter transactions only
					const { admin, executor } = context;
					const { counts, attempt } = await strictHydration(context);
					// A second folder family: the same owner, and no membership for alice.
					for (const table of ["member", "owner"])
						admin.run(
							`CREATE TABLE moved_rolebook_${table} AS SELECT * FROM folder_rolebook_${table}`,
						);
					admin.run("DELETE FROM moved_rolebook_member");
					await withImmediateRetry(executor, async (tx) => {
						const registry = (change: (rows: Rows) => Rows) =>
							attempt(tx, ["d1", "d2"], (statement, rows) =>
								statement === "registry" ? change(rows) : rows,
							);
						const scopes = async (states: ReturnType<typeof attempt>) =>
							(await states).map((state) =>
								inheritedEvidence(state)?.snapshot.memberships.map((item) => item.scope.id),
							);
						const folder = (rows: Rows) => rows.filter((row) => row.resource_type === "folder");
						const rest = (rows: Rows) => rows.filter((row) => row.resource_type !== "folder");
						// All on one transaction: ambiguous, then corrupt after a good row, then healthy.
						expect(await refusal(registry((rows) => [...rows, ...folder(rows)]))).toMatchObject(
							UNBOUND,
						);
						expect(
							await refusal(
								registry((rows) => [
									...folder(rows),
									...rest(rows).map((row) => ({ ...row, sharing_table_prefix: null })),
								]),
							),
						).toMatchObject(CORRUPT);
						expect(await scopes(registry((rows) => rows))).toEqual([["f0"], ["f0"]]);
						// The registry now names the other family, and the next attempt reads it.
						expect(
							await scopes(
								registry((rows) => [
									...rest(rows),
									...folder(rows).map((row) => ({ ...row, sharing_table_prefix: "moved" })),
								]),
							),
						).toEqual([[], []]);
						expect(counts).toEqual({ application: 2, registry: 1 });
					});
				}),
			30_000,
		);
	},
);

test("an inherited read session publishes the family registry only after every row decodes", async () => {
	const good = { sharing_table_prefix: "folder", resource_type: "folder" };
	const answers: (() => readonly SqlRow[])[] = [
		() => {
			throw new Error("disk I/O error");
		},
		() => [good, { sharing_table_prefix: null, resource_type: "document" }],
		() => [good],
	];
	let registryReads = 0;
	const executor = {
		async query(sql: string) {
			if (!sql.startsWith("SELECT sharing_table_prefix")) return { rows: [] };
			registryReads += 1;
			return { rows: answers.shift()?.() ?? [] };
		},
	} as unknown as ParameterizedSqliteExecutor;
	const session = sqliteInheritedReadSession(executor, tables);
	const owner = () => session.readOwner(TENANT, { type: "folder", id: "f0" });
	expect(await refusal(owner())).toMatchObject({ message: "disk I/O error" });
	expect(await refusal(owner())).toMatchObject(CORRUPT);
	expect(await owner()).toBeUndefined();
	expect(await owner()).toBeUndefined();
	expect(registryReads).toBe(3);
});

describe.each(["bun", "libsql", "worker"] as const)(
	"W3 mutation sentinel on SQLite (%s)",
	(driver) => {
		test("mutations enter the first-party sentinel before any generic gate; flat tenants keep the route", async () => {
			const directory = mkdtempSync(join(tmpdir(), "rolebook-w3-"));
			directories.push(directory);
			const path = join(directory, "db.sqlite");
			const admin = new Database(path);
			admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
			for (const statement of APPLICATION_SCHEMA) admin.run(statement);
			for (const type of ["folder", "document"]) {
				const family = hierarchyFamily(type);
				admin.run(family.schema);
				for (const migration of createResourceSharingMigrations(family.descriptor))
					admin.run(migration.sql);
			}
			const connection = open(driver, path);
			try {
				const { store, resources, adapters } = await setup(connection.executor, admin);
				const hostile = hostileIdentity();
				const sharing = await createVersionedSharing({
					definition: defineSharing({ policy, resources }),
					identity: hostile.identity,
					invitationTokens: createHmacInvitationTokens(invitationKey),
					policyStore: store,
				});
				const count = () =>
					(admin.query("SELECT count(*) AS n FROM folder_rolebook_member").get() as { n: number })
						.n;
				const grant = (tenantId: string, id: string) =>
					sharing.forTenant({ tenantId, actor: user("owner") }).execute({
						kind: "grantRole",
						resource: { type: "folder", id },
						subject: user("bob"),
						role: "viewer",
						idempotencyKey: `grant-${tenantId}-${id}`,
					});
				const before = count();
				for (const mode of ["throw", "ok"] as const) {
					hostile.state.mode = mode;
					// C0-1: the sentinel's thrown typed `enrolled` escapes execute unchanged (no effect,
					// no hostile-identity call — both checked below). Start each call only when its
					// refusal handler is attached. The worker executor (maxConnections: 2) runs both
					// at once if they are already started, and the second rejection is then unhandled.
					for (const attempt of [
						() => grant(TENANT, "f0"),
						() =>
							sharing.forTenant({ tenantId: TENANT, actor: user("bob") }).execute({
								kind: "acceptInvitation",
								resource: { type: "folder", id: "f0" },
								token: "not-a-token",
								idempotencyKey: "accept-1",
							} as never),
					]) {
						const error = await refusal(attempt());
						expect(error).toBeInstanceOf(HierarchyUnavailableError);
						expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
					}
				}
				expect(hostile.state.calls).toEqual([]);
				expect(count()).toBe(before);
				hostile.state.mode = "ok";
				const FLAT = "t3";
				await flatTenant(admin, adapters.folder as never, FLAT);
				admin.run(
					`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'bob', 1, 1, '[]', '[]', '{}', NULL)`,
					[FLAT],
				);
				expect(await grant(FLAT, "p1")).toMatchObject({ ok: true });
				expect(hostile.state.calls.length).toBeGreaterThan(0);
			} finally {
				await connection.close();
				admin.close();
			}
		}, 60_000);
	},
);

describe.each(["bun", "libsql", "worker"] as const)(
	"bootstrap integrity on SQLite public entries (%s)",
	(driver) => {
		test("deleted / replaced bootstrap ⇒ HIERARCHY_UNAVAILABLE on authorize, permissions, pages and writers", async () => {
			const directory = mkdtempSync(join(tmpdir(), "rolebook-bootstrap-"));
			directories.push(directory);
			const path = join(directory, "db.sqlite");
			const admin = new Database(path);
			admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
			for (const statement of APPLICATION_SCHEMA) admin.run(statement);
			for (const type of ["folder", "document"]) {
				const family = hierarchyFamily(type);
				admin.run(family.schema);
				for (const migration of createResourceSharingMigrations(family.descriptor))
					admin.run(migration.sql);
			}
			const connection = open(driver, path);
			try {
				const { sharing, localCalls } = await setup(connection.executor, admin);
				const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
				expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
				const entries = [
					() => as("alice").authorize(read("d1")),
					() => as("alice").permissions({ resource: { type: "document", id: "d1" } }),
					...(driver === "worker"
						? [() => as("alice").listAccessible({ type: "document", action: "read", limit: 10 })]
						: []),
					() =>
						as("owner").execute({
							kind: "grantRole",
							resource: { type: "folder", id: "f0" },
							subject: user("bob"),
							role: "viewer",
							idempotencyKey: "bootstrap-g1",
						}),
				];
				const members = () =>
					(admin.query("SELECT count(*) AS n FROM folder_rolebook_member").get() as { n: number })
						.n;
				for (const change of [
					"UPDATE tenant_admin SET incarnation = '2' WHERE workspace_id = ?",
					"DELETE FROM tenant_admin WHERE workspace_id = ?",
				]) {
					admin.run(change, [TENANT]);
					localCalls.length = 0;
					const before = members();
					for (const [index, attempt] of entries.entries()) {
						// Every entry throws the typed closed refusal with its exact reason (C0-1: the writer
						// throws too). Reads prove the bootstrap row: `corrupt`. This fixture configures no
						// enrolled writer, so the writer stops at the W3 mutation sentinel (`enrolled`)
						// BEFORE any bootstrap proof; enrolled-writer bootstrap refusal (`corrupt`) is
						// owned by the hierarchy-commands suites.
						const writer = index === entries.length - 1;
						const outcome = await refusal(attempt() as Promise<unknown>);
						expect({ change, index, typed: outcome instanceof HierarchyUnavailableError }).toEqual({
							change,
							index,
							typed: true,
						});
						expect(outcome).toMatchObject({
							code: "HIERARCHY_UNAVAILABLE",
							reason: writer ? "enrolled" : "corrupt",
						});
					}
					expect(members()).toBe(before);
					// Refused before any local identity resolution.
					expect(localCalls).toEqual([]);
					admin.run(
						"INSERT OR REPLACE INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
						[TENANT],
					);
				}
				expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
			} finally {
				await connection.close();
				admin.close();
			}
		}, 60_000);
	},
);
