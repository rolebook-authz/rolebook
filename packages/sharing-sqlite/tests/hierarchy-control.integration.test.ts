import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
/**
 * C1 authenticated hierarchy control v4: the
 * HELD SQLite control facade on bun:sqlite, libSQL and the default worker host. Every lifecycle
 * effect here is reached ONLY through `createSqliteHierarchyControl(...).forTenant(...)` (actor
 * methods) or its internal operator/server jobs; the dormant store's fixture `enroll` is never used
 * for authorization evidence (it appears only in the fixture-split test).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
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
	controlActivate,
	getVersionedTransactionRuntime,
	HierarchyControlOutcome,
	hierarchyCommandConfigurationGeneration,
	hierarchyReadRuntime,
} from "@rolebook/sharing/internal/transaction-runtime";
import corpus from "../../sharing-testkit/fixtures/hierarchy-readmission-v1.json";
import { exerciseEpochRotation } from "../../sharing/tests/hierarchy-epoch-scenarios.js";
import { getSqliteAdapterAuthority } from "../src/adapter.js";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import { bunQueryWorkerHost, type QueryWorkerHost } from "../src/bun-query-host.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { sqliteHierarchyAuthorityOf } from "../src/hierarchy-commands.js";
import {
	createSqliteHierarchyControl,
	isSqliteHierarchyControl,
	sqliteHierarchyControlAuthorityOf,
	sqliteHierarchyControlCommandsOf,
	sqliteHierarchyControlOperations,
	sqliteHierarchyControlReadConfirmerOf,
} from "../src/hierarchy-control.js";
import {
	configureSqliteAdapterHierarchyReads,
	registerInheritedCorruptionConfirmation,
} from "../src/hierarchy-reads.js";
import {
	createSqliteHierarchyStore,
	hierarchyControlTables,
	sqliteControlSession,
} from "../src/hierarchy-store.js";
import * as packageRoot from "../src/index.js";
import {
	applyPolicyStoreMigrations,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	withImmediateRetry,
} from "../src/index.js";
import {
	createSqliteHierarchyControl as publicControl,
	rotateSqliteHierarchyEpoch,
} from "../src/inherited-sharing.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";
import { createSqlitePolicyFence } from "../src/policy-store.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { hierarchyFamily } from "./support.js";

const TENANT = "t1";
const EPOCH = "epoch-1";
const tables = hierarchyControlTables();
const TYPES = ["workspace", "folder", "document", "extra"] as const;
const structural = ["read", "manage", "create", "add", "remove", "delete", "move"];
const user = (id: string) => ({ type: "user", id });
const ref = (type: string, id: string) => ({ type, id });
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const roles = {
	tenant_operator: {
		scope: "tenant_admin",
		rules: [{ effect: "allow", permission: "tenant_admin:*" }],
	},
	tenant_no_enroll: {
		scope: "tenant_admin",
		rules: [{ effect: "deny", permission: "tenant_admin:enroll" }],
	},
	tenant_no_release: {
		scope: "tenant_admin",
		rules: [{ effect: "deny", permission: "tenant_admin:release" }],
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
	document_owner: {
		scope: "document",
		rules: [
			{ effect: "allow", permission: "document:read" },
			{ effect: "allow", permission: "document:manage" },
		],
	},
	document_viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	extra_owner: { scope: "extra", rules: [{ effect: "allow", permission: "extra:manage" }] },
	extra_viewer: { scope: "extra", rules: [{ effect: "allow", permission: "extra:read" }] },
} as const;

const resources = {
	tenant_admin: {
		actions: ["root_create", "root_place", "adopt", "enroll", "activate", "release", "repair"],
	},
	workspace: { actions: structural },
	folder: { parent: "workspace", actions: structural },
	document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
	extra: { actions: ["read", "manage"] },
} as const;

const policy = definePolicy({ version: "1", resources, roles } as never);
/** Same graph, one more custom role: a legitimate G/T change (readmit / release-to-building). */
const policy2 = definePolicy({
	version: "2",
	resources,
	roles: {
		...roles,
		folder_auditor: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
} as never);

const commandMap = {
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

const sharingConfig = (type: string, adapter: unknown) => ({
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
const operator: readonly Assignment[] = [["tenant_operator", "tenant_admin", "admin", "self"]];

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

type Driver = "bun" | "libsql" | "worker";

/**
 * TEST-ONLY statement trace of the adapter connection (bun driver): every statement the checked
 * executor prepares, in order, so transaction boundaries (BEGIN/ROLLBACK/COMMIT) prove sequencing
 * by identity rather than timing. `hook` may act (on the admin connection) at an exact statement.
 */
interface SqlTrace {
	readonly statements: string[];
	hook: ((sql: string) => void) | undefined;
}

function open(driver: Driver, path: string, trace?: SqlTrace) {
	if (driver === "worker") {
		// TEST-ONLY worker host wrapper (precedent: access-page-consistency): records the
		// transaction protocol messages as the same BEGIN/statement/COMMIT/ROLLBACK trace.
		const host: QueryWorkerHost = (filename, events) => {
			const handle = bunQueryWorkerHost(filename, events);
			return {
				...handle,
				post: (message) => {
					if (trace) {
						let request: { op?: string; mode?: string; sql?: string } = {};
						try {
							request = JSON.parse(String(message)) as typeof request;
						} catch {
							request = {};
						}
						const sql =
							request.op === "begin"
								? request.mode === "immediate"
									? "BEGIN IMMEDIATE"
									: "BEGIN DEFERRED"
								: request.op === "commit"
									? "COMMIT"
									: request.op === "rollback"
										? "ROLLBACK"
										: request.op === "tx-query" || request.op === "query"
											? request.sql
											: undefined;
						if (sql !== undefined) {
							trace.statements.push(sql);
							trace.hook?.(sql);
						}
					}
					handle.post(message);
				},
			};
		};
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: path, maxConnections: 2 },
			host,
		);
		return { executor, close: async () => executor.close() };
	}
	if (driver === "bun") {
		if (!trace) {
			const executor = createBunSqliteExecutor(path);
			return { executor, close: () => executor.close() };
		}
		// Fault injection: the trace records and acts on each statement through a handle the test
		// keeps (see retained-handle.mjs).
		const database = new Database(path);
		database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
		const executor = createBunSqliteExecutor(() =>
			retainedHandleForFaultInjection(database, {
				prepare(sql: string) {
					trace.statements.push(sql);
					trace.hook?.(sql);
					return undefined;
				},
			}),
		);
		return { executor, close: () => executor.close() };
	}
	const client = createClient({ url: `file:${path}` });
	if (trace) {
		// TEST-ONLY libSQL trace: the same transaction-boundary/statement record (write = BEGIN
		// IMMEDIATE); ROLLBACK is recorded once, at rollback() or at close() without a commit.
		const transaction = client.transaction.bind(client);
		(client as unknown as { transaction: (mode: never) => Promise<unknown> }).transaction = async (
			mode: never,
		) => {
			trace.statements.push(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
			trace.hook?.(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
			const tx = (await transaction(mode)) as unknown as Record<
				string,
				(...args: never[]) => unknown
			>;
			let ended = false;
			const end = (sql: "COMMIT" | "ROLLBACK") => {
				if (ended) return;
				ended = true;
				trace.statements.push(sql);
				trace.hook?.(sql);
			};
			const execute = tx.execute?.bind(tx);
			const commit = tx.commit?.bind(tx);
			const rollback = tx.rollback?.bind(tx);
			const close = tx.close?.bind(tx);
			Object.assign(tx, {
				execute: (statement: { sql?: string } | string) => {
					const sql = typeof statement === "string" ? statement : statement?.sql;
					if (typeof sql === "string") {
						trace.statements.push(sql);
						trace.hook?.(sql);
					}
					return execute?.(statement as never);
				},
				commit: async () => {
					const result = await commit?.();
					end("COMMIT");
					return result;
				},
				rollback: () => {
					end("ROLLBACK");
					return rollback?.();
				},
				close: () => {
					end("ROLLBACK");
					return close?.();
				},
			});
			return tx;
		};
	}
	// The executor owns the client from here on; nothing else uses it.
	const libsql = createLibsqlExecutor(() => client);
	return { executor: libsql, close: () => libsql.close() };
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
	const error = await promise.then(
		(value) => ({ resolved: value }),
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(HierarchyUnavailableError);
	expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason });
}

/**
 * TEST-ONLY exact error-reference proof: registered FIRST for each primary
 * adapter options identity (first registration wins, so the facade's own registration is ignored),
 * it saves the internal-only `originalError` third argument and delegates unchanged to the facade's
 * own same-capture read confirmer. No executor/public/HTTP/observer hook.
 */
function errorReferenceCapture() {
	let saved: object[] = [];
	/** The delegated same-facade confirmation's own settled outcome, per outward call. */
	let outcomes: ({ result: unknown } | { error: unknown })[] = [];
	let delegate: ((tenantId: string, predicate: never) => Promise<unknown>) | undefined;
	return {
		register(adapters: Record<string, unknown>) {
			for (const adapter of Object.values(adapters)) {
				const context = getSqliteAdapterAuthority(adapter as never);
				if (!context) throw new Error("missing adapter authority");
				registerInheritedCorruptionConfirmation(
					context.options,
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
			}
		},
		bind(control: object) {
			delegate = sqliteHierarchyControlReadConfirmerOf(control) as typeof delegate;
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
type ErrorReferenceCapture = ReturnType<typeof errorReferenceCapture>;

async function setup(
	driver: Driver,
	errorCapture?: ErrorReferenceCapture,
	inheriting = false,
	recursiveFolders = false,
) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-hier-control-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	const sqlTrace: SqlTrace = { statements: [], hook: undefined };
	const connection = open(driver, path, sqlTrace);
	const executor: ParameterizedSqliteExecutor = connection.executor;
	for (const type of TYPES) {
		const family = hierarchyFamily(type);
		db.run(family.schema);
		await packageRoot.applyResourceSharingMigrations(executor, family.descriptor);
	}
	db.run(`CREATE TABLE tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`);
	db.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const store = createSqlitePolicyStore({ executor });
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
	const deployedPolicy = recursiveFolders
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
	const setIdentity = (id: string, assignments: readonly Assignment[], eligible = true) =>
		db.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, ?, 1, ?, '[]', '{}', NULL)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET eligible = excluded.eligible,
  revision = identity_projection.revision + 1, assignments = excluded.assignments`,
			[
				TENANT,
				id,
				eligible ? 1 : 0,
				JSON.stringify(
					assignments.map(([role, type, scopeId, appliesTo]) => ({
						subject: user(id),
						role,
						scope: { resource: ref(type, scopeId), appliesTo },
					})),
				),
			],
		);
	setIdentity("alice", [...operator, ["space_admin", "workspace", "w1", "self"]]);
	setIdentity("bob", []);
	setIdentity("erin", operator, false);
	setIdentity("nora", [...operator, ["tenant_no_enroll", "tenant_admin", "admin", "self"]]);
	setIdentity("rita", [...operator, ["tenant_no_release", "tenant_admin", "admin", "self"]]);
	db.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[TENANT],
	);

	const resourceConfig = (type: string, adapter: unknown) => ({
		...sharingConfig(type, adapter),
		...(inheriting && Object.hasOwn(commandMap.types, type) && { inheritance: "ancestors" }),
	});
	const bound = bindHierarchyCommandConfiguration(
		deployedPolicy,
		Object.fromEntries(TYPES.map((type) => [type, resourceConfig(type, {})])) as never,
		commandMap as never,
	);
	/** One deployment: adapters, projection and sharing configured for `epoch`. */
	const deployment = async (
		epoch: string,
		overrides: Record<string, unknown> = {},
		/** Construction proof (1): this command type binds a distinct (lookalike) projection. */
		lookalikeType?: string,
		/** Only the primary deployment carries the test error-reference capture. */
		registerCapture = false,
		changeManagement = false,
		configurationLabel = "config-1",
	) => {
		const generation = hierarchyCommandConfigurationGeneration(configurationLabel, bound);
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const lookalike = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const adapters = Object.fromEntries(
			TYPES.map((type) => {
				const own = type === lookalikeType ? lookalike : projection;
				const adapter = createSqliteSharingAdapter({
					executor,
					resource: hierarchyFamily(type).descriptor,
					lockEligibleSubjects: own.lockEligibleSubjects,
					fencePolicy: createSqlitePolicyFence(),
				});
				configureSqliteAdapterHierarchyReads(adapter, {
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
			...overrides,
		} as never;
		if (registerCapture && lookalikeType === undefined) errorCapture?.register(adapters);
		// A lookalike deployment is only for the construction proof (its construction must throw).
		const control =
			lookalikeType === undefined
				? createSqliteHierarchyControl(options)
				: (undefined as unknown as ReturnType<typeof createSqliteHierarchyControl>);
		if (registerCapture && lookalikeType === undefined) errorCapture?.bind(control);
		return { sharing, adapters, options, control };
	};
	const primary = await deployment(EPOCH, {}, undefined, true);
	const control = primary.control;
	const as = (id: string, facade = control) =>
		facade.forTenant({ tenantId: TENANT, actor: user(id) });
	const operations = sqliteHierarchyControlOperations(control);
	if (!operations) throw new Error("missing operations");
	const admission = () =>
		db
			.query(
				`SELECT state, resumes_state, CAST(lifecycle_generation AS TEXT) AS lifecycle, authority_epoch, receipt_digest, last_admitted_receipt_digest, last_admitted_lifecycle_generation,
  inheriting_types, CAST(policy_generation AS TEXT) AS policy_generation, quarantine_reason
FROM main."${tables.admission}" WHERE tenant_id = ?`,
			)
			.get(TENANT) as Record<string, unknown> | null;
	const receipts = () =>
		db
			.query(
				`SELECT idempotency_key, operation, result_kind, authority_epoch, CAST(lifecycle_generation AS TEXT) AS lifecycle
FROM main."${tables.controlReceipt}" WHERE tenant_id = ? ORDER BY created_at, idempotency_key`,
			)
			.all(TENANT) as Record<string, unknown>[];
	const progress = () =>
		db
			.query(`SELECT * FROM main."${tables.verifierProgress}" WHERE tenant_id = ?`)
			.get(TENANT) as Record<string, unknown> | null;
	const barrier = () =>
		db
			.query(
				`SELECT CAST(revision AS TEXT) AS revision, CAST(enrollment_lifecycle AS TEXT) AS mark FROM main."${tables.barrier}" WHERE tenant_id = ?`,
			)
			.get(TENANT) as { revision: string; mark: string | null } | null;
	const inventory = () =>
		db.query(`SELECT * FROM main."${tables.inventory}" WHERE tenant_id = ?`).get(TENANT);
	/** A structural defect a hierarchy writer can never commit (admin connection, FK off). */
	const seedLinkedResources = () => {
		for (const type of ["workspace", "folder"])
			db.run(
				`INSERT OR IGNORE INTO ${type}(workspace_id,id,version,visibility) SELECT tenant_id,resource_id,'1','private' FROM "${tables.link}" WHERE resource_type=?`,
				[type],
			);
	};
	const insertOrphan = (id: string) => {
		db.run("PRAGMA foreign_keys=OFF");
		db.run(
			`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES (?, 'folder', ?, 'workspace', 'missing', 0, 1)`,
			[TENANT, id],
		);
		db.run("PRAGMA foreign_keys=ON");
	};
	const hRevision = () =>
		(
			db
				.query(
					`SELECT CAST(revision AS TEXT) AS r FROM main."${tables.hierarchyTenant}" WHERE tenant_id = ?`,
				)
				.get(TENANT) as { r: string } | null
		)?.r;
	/** Enroll, inventory and activate through the facade only. */
	const activateTenant = async () => {
		expect(await as("alice").enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
			status: "enrolled",
		});
		expect(await operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
		expect(await as("alice").activate({ idempotencyKey: "activate-1" })).toMatchObject({
			status: "activated",
		});
	};
	return {
		bootstrapProvider,
		db,
		store,
		executor,
		control,
		primary,
		deployment,
		as,
		operations,
		admission,
		receipts,
		progress,
		barrier,
		inventory,
		hRevision,
		sqlTrace,
		insertOrphan,
		seedLinkedResources,
		activateTenant,
		close: async () => {
			db.close();
			await connection.close();
		},
	};
}

describe.each(["bun", "libsql", "worker"] as const)(
	"C1 SQLite hierarchy control (%s)",
	(driver) => {
		test("adoption authorizes enrollment, resumes placement and replays receipts", async () => {
			const fx = await setup(driver, undefined, true, true);
			try {
				const tenantId = TENANT;
				let admin = publicControl(fx.primary.options).forTenant({
					tenantId,
					actor: user("alice"),
				});
				const root = ref("workspace", "root"),
					folder = ref("folder", "nested"),
					document = ref("document", "doc");
				const deep = Array.from({ length: 16 }, (_, i) => ref("folder", `branch-${i}`));
				const tree = [root, folder, document, ...deep];
				const rootPlacement = { resource: root, parent: null };
				const batch = {
					idempotencyKey: "tree",
					placements: [
						{ resource: document, parent: folder },
						{ resource: folder, parent: root },
					],
				};
				const enroll = { idempotencyKey: "existing" };
				for (const target of tree) {
					fx.db.run(
						`INSERT INTO ${target.type} (workspace_id,id,version,visibility) VALUES (?,?,'v1','private')`,
						[tenantId, target.id],
					);
				}
				fx.db.run(
					"INSERT INTO workspace (workspace_id,id,version,visibility) VALUES ('other','foreign','1','private')",
				);
				expect(await fx.as("bob").enrollForAdoption(enroll)).toEqual({ status: "denied" });
				expect(await fx.as("nora").enrollForAdoption(enroll)).toEqual({ status: "denied" });
				expect(await admin.enrollForAdoption(enroll)).toMatchObject({ status: "not_initialized" });
				expect(await fx.admission()).toBeFalsy();
				for (const target of tree) {
					expect(
						await fx.primary.adapters[target.type]?.initializeResource({
							tenantId,
							resourceId: target.id,
							owner: user("alice"),
							actor: user("alice"),
							occurredAt: new Date(),
						}),
					).toBe("applied");
				}
				fx.db.run(
					`INSERT INTO folder_rolebook_member (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES (?, ?, 'user', 'bob', 'viewer', 1, 'user', 'alice')`,
					[tenantId, folder.id],
				);
				expect(await admin.enroll(enroll)).toMatchObject({ status: "unlinked_resources" });
				expect(await admin.enrollForAdoption(enroll)).toMatchObject({ status: "enrolled" });
				expect(await admin.enroll(enroll)).toEqual({ status: "conflict" });
				expect(await fx.operations.runInventoryBatch(tenantId)).toEqual({
					status: "inventory_incomplete",
				});
				expect(await admin.activate({ idempotencyKey: "go" })).toMatchObject({
					status: "unlinked_resources",
				});
				await expectRefusal(
					admin.structure.create({
						resource: ref("workspace", "closed"),
						parent: null,
						occurredAt: new Date(),
						createResource: async () => "applied",
					}),
					"building",
				);
				const bad = { idempotencyKey: "bad", placements: [{ resource: folder, parent: null }] };
				expect(await admin.adoptBatch(bad)).toEqual({ status: "conflict" });
				const missing = {
					idempotencyKey: "missing",
					placements: [{ resource: folder, parent: ref("workspace", "foreign") }],
				};
				expect(await fx.as("bob").adoptBatch(missing)).toEqual({ status: "denied" });
				expect(await admin.adoptBatch(missing)).toEqual({
					status: "not_initialized",
					type: "workspace",
				});
				expect(await admin.adoptBatch(batch)).toEqual({ status: "conflict" });
				const receipt = tables.controlReceipt;
				const originalReceipts = fx.db.query(`SELECT * FROM "${receipt}"`).all();
				fx.db.exec(`ALTER TABLE "${receipt}" RENAME TO old_receipts`);
				fx.db.exec(`CREATE TABLE "${receipt}" (
  tenant_id TEXT NOT NULL REFERENCES "${tables.admission}" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  operation TEXT NOT NULL CHECK (operation IN ('enroll', 'activate', 'release')),
  actor_digest TEXT NOT NULL CHECK (length(actor_digest) = 71 AND substr(actor_digest, 1, 7) = 'sha256:' AND substr(actor_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 71 AND substr(request_digest, 1, 7) = 'sha256:' AND substr(request_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  authority_epoch TEXT NOT NULL CHECK (length(authority_epoch) BETWEEN 1 AND 128),
  lifecycle_generation INTEGER NOT NULL CHECK (lifecycle_generation > 0),
  result_kind TEXT NOT NULL CHECK (result_kind IN ('enrolled', 'activated', 'released_active', 'released_building')),
  result_digest TEXT NOT NULL CHECK (length(result_digest) = 71 AND substr(result_digest, 1, 7) = 'sha256:' AND substr(result_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 32),
  PRIMARY KEY (tenant_id, idempotency_key),
  CHECK (
    (operation = 'enroll' AND result_kind = 'enrolled')
    OR (operation = 'activate' AND result_kind = 'activated')
    OR (operation = 'release' AND result_kind IN ('released_active', 'released_building'))
  )
) STRICT`);
				fx.db.exec(`INSERT INTO "${receipt}" SELECT * FROM old_receipts; DROP TABLE old_receipts`);
				const receiptMigrations = packageRoot.createHierarchyControlMigrations();
				const receiptStep = (suffix: string) => {
					const step = receiptMigrations.find((m) => m.name.endsWith(`${receipt}:${suffix}`));
					if (!step) throw new Error("Missing receipt migration");
					fx.db.exec(step.sql);
				};
				receiptStep("guard");
				expect(() => receiptStep("validate")).toThrow(
					"Incompatible hierarchy control receipt table",
				);
				receiptStep("release-guard");
				await packageRoot.applyResourceSharingMigrations(
					fx.executor,
					hierarchyFamily("workspace").descriptor,
				);
				receiptStep("guard");
				receiptStep("validate");
				receiptStep("release-guard");
				expect(() => fx.db.run(`UPDATE "${receipt}" SET operation=operation`)).toThrow(
					"rolebook control receipts are immutable",
				);
				expect(fx.db.query(`SELECT * FROM "${receipt}"`).all()).toEqual(originalReceipts);
				expect(
					await admin.adoptBatch({ idempotencyKey: "root", placements: [rootPlacement] }),
				).toMatchObject({ status: "adopted" });
				const next = await fx.deployment(EPOCH, {}, undefined, false, false, "config-2");
				admin = publicControl(next.options).forTenant({ tenantId, actor: user("alice") });
				const operations = sqliteHierarchyControlOperations(next.control);
				if (!operations) throw new Error("missing operations");
				await expectRefusal(admin.adoptBatch(batch), "policy_incompatible");
				expect(await admin.activate({ idempotencyKey: "readmit" })).toEqual({
					status: "inventory_incomplete",
				});
				expect(await fx.admission()).toMatchObject({ state: "building", receipt_digest: null });
				expect(await admin.activate({ idempotencyKey: "go" })).toMatchObject({
					status: "unlinked_resources",
				});
				const state = async () => ({
					links: fx.db
						.query(`SELECT * FROM "${tables.link}" ORDER BY resource_type,resource_id`)
						.all(),
					h: fx.hRevision(),
					receipts: fx.receipts(),
				});
				const before = await state();
				const chain = deep.map((resource, i) => ({
					resource,
					parent: i === 0 ? root : (deep[i - 1] as typeof root),
				}));
				expect(
					await admin.adoptBatch({
						idempotencyKey: "too-deep",
						placements: [...chain, { resource: document, parent: deep[15] as typeof root }],
					}),
				).toEqual({ status: "conflict" });
				expect(await state()).toEqual(before);
				expect(
					await admin.adoptBatch({
						idempotencyKey: "loop",
						placements: [
							{ resource: deep[0] as typeof root, parent: deep[1] as typeof root },
							{ resource: deep[1] as typeof root, parent: deep[0] as typeof root },
						],
					}),
				).toEqual({ status: "conflict" });
				expect(await state()).toEqual(before);
				fx.db.run("UPDATE identity_projection SET expires_at=? WHERE id='alice'", [
					Date.now() + 1000,
				]);
				fx.sqlTrace.hook = (text) => {
					if (text.startsWith("INSERT INTO") && text.includes(tables.link)) {
						fx.sqlTrace.hook = undefined;
						Bun.sleepSync(1050);
					}
				};
				const failure = await admin.adoptBatch(batch).catch((error: unknown) => error);
				expect(failure).toMatchObject({
					reason: expect.stringMatching(/^(identity_unavailable|dependency_unavailable)$/),
				});
				expect(await state()).toEqual(before);
				fx.db.run("UPDATE identity_projection SET expires_at=NULL WHERE id='alice'");
				const result = await admin.adoptBatch(batch);
				expect(result).toMatchObject({ status: "adopted" });
				expect(
					await admin.adoptBatch({ ...batch, placements: [...batch.placements].reverse() }),
				).toEqual(result);
				expect(await admin.adoptBatch({ ...batch, placements: [rootPlacement] })).toEqual({
					status: "conflict",
				});
				expect(
					fx.db.query(`SELECT subtree_height FROM "${tables.link}" WHERE resource_id='root'`).get(),
				).toEqual({ subtree_height: 2 });
				expect(
					await admin.adoptBatch({ idempotencyKey: "depth-limit", placements: chain }),
				).toMatchObject({ status: "adopted" });
				expect(await operations.runInventoryBatch(tenantId)).toEqual({
					status: "inventory_incomplete",
				});
				expect(await admin.activate({ idempotencyKey: "blocked" })).toEqual({
					status: "inventory_incomplete",
				});
				fx.db.run(
					"DELETE FROM folder_rolebook_member WHERE tenant_id=? AND resource_id=? AND subject_id='bob'",
					[tenantId, folder.id],
				);
				expect(await operations.runInventoryBatch(tenantId)).toEqual({ status: "complete" });
				expect(await admin.activate({ idempotencyKey: "go" })).toMatchObject({
					status: "activated",
				});
				expect(await admin.adoptBatch(batch)).toEqual({ status: "conflict" });
				expect(await admin.adoptBatch({ ...batch, idempotencyKey: "later" })).toEqual({
					status: "invalid_state",
					state: "active",
				});
			} finally {
				await fx.close();
			}
		}, 60000);
		test("enroll: allow writes A/H/sticky B and exactly one J; replay and conflicts are closed", async () => {
			const t = await setup(driver);
			try {
				const before = t.barrier();
				const result = await t.as("alice").enroll({ idempotencyKey: "k-enroll" });
				expect(result).toMatchObject({ status: "enrolled" });
				const lifecycle = (result as { lifecycleGeneration: string }).lifecycleGeneration;
				expect(t.admission()).toMatchObject({
					state: "building",
					lifecycle,
					authority_epoch: EPOCH,
					receipt_digest: null,
					inheriting_types: "[]",
				});
				expect(t.barrier()).toEqual({ revision: lifecycle, mark: lifecycle });
				expect(Number(lifecycle)).toBe(Number(before?.revision ?? "0") + 1);
				expect(t.hRevision()).toBe("1");
				expect(t.receipts()).toEqual([
					{
						idempotency_key: "k-enroll",
						operation: "enroll",
						result_kind: "enrolled",
						authority_epoch: EPOCH,
						lifecycle,
					},
				]);
				// Same request replays the receipt (rolled back: no barrier advance, no second J).
				const barrierAfter = t.barrier();
				expect(await t.as("alice").enroll({ idempotencyKey: "k-enroll" })).toEqual(result);
				expect(t.barrier()).toEqual(barrierAfter);
				expect(t.receipts()).toHaveLength(1);
				// Another actor with an allowed decision, same key ⇒ conflict.
				t.db.run(
					`UPDATE identity_projection SET assignments = ?, revision = revision + 1 WHERE id = 'bob'`,
					[
						JSON.stringify([
							{
								subject: user("bob"),
								role: "tenant_operator",
								scope: { resource: ref("tenant_admin", "admin"), appliesTo: "self" },
							},
						]),
					],
				);
				expect(await t.as("bob").enroll({ idempotencyKey: "k-enroll" })).toEqual({
					status: "conflict",
				});
				// Another operation with the same key ⇒ conflict (activation decision allowed).
				expect(await t.as("alice").activate({ idempotencyKey: "k-enroll" })).toEqual({
					status: "conflict",
				});
				// A new key on an enrolled tenant ⇒ already_enrolled, after the decision, no effect.
				expect(await t.as("alice").enroll({ idempotencyKey: "k-2" })).toEqual({
					status: "already_enrolled",
					state: "building",
				});
				expect(t.receipts()).toHaveLength(1);
				expect(t.barrier()).toEqual(barrierAfter);
			} finally {
				await t.close();
			}
		}, 60_000);

		test("enroll: Core deny, identity deny and ineligible actor roll everything back", async () => {
			const t = await setup(driver);
			try {
				// bob: no assignment (Core deny); nora: identity deny wins; erin: valid ineligible actor.
				for (const actor of ["bob", "nora", "erin"])
					expect({
						actor,
						result: await t.as(actor).enroll({ idempotencyKey: `k-${actor}` }),
					}).toEqual({
						actor,
						result: { status: "denied" },
					});
				// No complete local projection for the actor: identity unavailable (closed, typed).
				await expectRefusal(
					t.as("zed").enroll({ idempotencyKey: "k-zed" }),
					"identity_unavailable",
				);
				expect(t.admission()).toBeNull();
				expect(t.barrier()?.mark ?? null).toBeNull();
				expect(t.receipts()).toEqual([]);
				expect(t.hRevision()).toBeUndefined();
			} finally {
				await t.close();
			}
		}, 60_000);

		test("enroll: missing, duplicate or replaced bootstrap row is unavailable and never enrolls", async () => {
			const t = await setup(driver);
			try {
				t.db.run("DELETE FROM tenant_admin");
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "k" }), "corrupt");
				t.db.run(
					`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1'), (?, 'admin2', 'v1', '1')`,
					[TENANT, TENANT],
				);
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "k" }), "corrupt");
				expect(t.admission()).toBeNull();
				t.db.run("DELETE FROM tenant_admin WHERE id = 'admin2'");
				expect(await t.as("alice").enroll({ idempotencyKey: "k" })).toMatchObject({
					status: "enrolled",
				});
				// A replaced bootstrap (new incarnation) after enrollment: every control action refuses.
				t.db.run("UPDATE tenant_admin SET incarnation = '2'");
				await expectRefusal(t.as("alice").activate({ idempotencyKey: "a" }), "corrupt");
				await expectRefusal(t.operations.runInventoryBatch(TENANT), "corrupt");
				expect(t.admission()).toMatchObject({ state: "building" });
			} finally {
				await t.close();
			}
		}, 60_000);

		test("absent A: not_enrolled only after the Core decision, never an effect; sticky B is corrupt", async () => {
			const t = await setup(driver);
			try {
				expect(await t.as("bob").activate({ idempotencyKey: "a" })).toEqual({ status: "denied" });
				expect(await t.as("alice").activate({ idempotencyKey: "a" })).toEqual({
					status: "not_enrolled",
				});
				expect(await t.as("alice").releaseQuarantine({ idempotencyKey: "r" })).toEqual({
					status: "not_enrolled",
				});
				expect(await t.as("alice").repairHeights()).toEqual({ status: "not_enrolled" });
				expect(t.barrier()?.mark ?? null).toBeNull();
				expect(t.admission()).toBeNull();
				// A sticky mark without A is corruption for every operation (never re-enrollable).
				t.db.run(
					`INSERT INTO main."${tables.barrier}" (tenant_id, revision, enrollment_lifecycle) VALUES (?, 5, 5)
ON CONFLICT (tenant_id) DO UPDATE SET enrollment_lifecycle = 5, revision = 5`,
					[TENANT],
				);
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "k" }), "corrupt");
				await expectRefusal(t.as("alice").activate({ idempotencyKey: "a" }), "corrupt");
			} finally {
				await t.close();
			}
		}, 60_000);

		test("inventory is a server job; final activation writes active/inheriting/receipt-v3 and one J", async () => {
			const t = await setup(driver);
			try {
				expect(await t.as("alice").enroll({ idempotencyKey: "e" })).toMatchObject({
					status: "enrolled",
				});
				// No progress yet: incomplete, rolled back (no J, no lifecycle change).
				const enrolled = t.admission();
				expect(await t.as("alice").activate({ idempotencyKey: "a" })).toEqual({
					status: "inventory_incomplete",
				});
				expect(t.admission()).toEqual(enrolled);
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				expect(t.inventory()).toMatchObject({ complete: 1 });
				// Core deny precedes the activation effect.
				expect(await t.as("bob").activate({ idempotencyKey: "a" })).toEqual({ status: "denied" });
				const activated = await t.as("alice").activate({ idempotencyKey: "a" });
				expect(activated).toMatchObject({ status: "activated" });
				const lifecycle = (activated as { lifecycleGeneration: string }).lifecycleGeneration;
				const row = t.admission();
				expect(row).toMatchObject({ state: "active", lifecycle });
				expect(String(row?.receipt_digest)).toMatch(/^sha256:[0-9a-f]{64}$/);
				expect(JSON.parse(String(row?.inheriting_types))).toEqual([
					"document",
					"folder",
					"workspace",
				]);
				expect(t.receipts().map((receipt) => receipt.operation)).toEqual(["enroll", "activate"]);
				// Replay of the same activation returns the receipt result; a fresh key on an active
				// tenant with a current tuple is a closed lifecycle refusal.
				expect(await t.as("alice").activate({ idempotencyKey: "a" })).toEqual(activated);
				await expectRefusal(t.as("alice").activate({ idempotencyKey: "a2" }), "lifecycle_mismatch");
				// The inventory job never runs on an active tenant.
				await expectRefusal(t.operations.runInventoryBatch(TENANT), "lifecycle_mismatch");
			} finally {
				await t.close();
			}
		}, 60_000);

		test("adding the adoption permission preserves the active configuration digest, reads and writes", async () => {
			const t = await setup(driver, undefined, true);
			try {
				const { adoption: _adoption, ...actions } = commandMap.bootstrap.actions;
				const legacy = await t.deployment(EPOCH, {
					commands: { ...commandMap, bootstrap: { ...commandMap.bootstrap, actions } },
				});
				expect(legacy.control.configuration.digest).toBe(t.control.configuration.digest);
				const actor = t.as("alice", legacy.control);
				expect(await actor.enroll({ idempotencyKey: "enroll" })).toMatchObject({
					status: "enrolled",
				});
				expect(
					await sqliteHierarchyControlOperations(legacy.control)?.runInventoryBatch(TENANT),
				).toEqual({ status: "complete" });
				expect(await actor.activate({ idempotencyKey: "activate" })).toMatchObject({
					status: "activated",
				});
				const active = t.admission();
				const result = await t.as("alice").structure.create({
					resource: ref("workspace", "w9"),
					parent: null,
					occurredAt: new Date(),
					createResource: async (tx) => {
						await tx.query(
							`INSERT INTO workspace (workspace_id, id, version, visibility) VALUES (?, 'w9', 'v1', 'private')`,
							[TENANT],
						);
						return "applied";
					},
				});
				expect(result).toMatchObject({ status: "applied" });
				expect(
					t.db
						.query(`SELECT resource_id FROM main."${tables.link}" WHERE tenant_id = ?`)
						.all(TENANT),
				).toEqual([{ resource_id: "w9" }]);
				expect(
					await t.primary.sharing
						.forTenant({ tenantId: TENANT, actor: user("alice") })
						.authorize({ resource: ref("workspace", "w9"), action: "read" } as never),
				).toMatchObject({ allowed: true });
				expect(t.admission()).toEqual(active);
				// The control facade did not write J for structure.
				expect(t.receipts()).toHaveLength(2);
			} finally {
				await t.close();
			}
		}, 60_000);

		test("readmit after a custom-role change: new building lifecycle, cleared receipt, no J", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				const active = t.admission();
				expect(await publish(t.store, policy2)).toMatchObject({
					status: "activated",
					generation: "2",
				});
				// Stale active authority is never served: structure refuses until readmit+activation.
				await expectRefusal(
					t.as("alice").structure.create({
						resource: ref("workspace", "w8"),
						parent: null,
						occurredAt: new Date(),
						createResource: async () => "applied",
					}),
					"policy_incompatible",
				);
				expect(await t.as("alice").activate({ idempotencyKey: "readmit" })).toEqual({
					status: "inventory_incomplete",
				});
				const readmitted = t.admission();
				expect(readmitted).toMatchObject({
					state: "building",
					receipt_digest: null,
					inheriting_types: "[]",
					policy_generation: "2",
				});
				expect(Number(readmitted?.lifecycle)).toBeGreaterThan(Number(active?.lifecycle));
				expect(t.inventory()).toBeNull();
				expect(t.receipts().map((receipt) => receipt.operation)).toEqual(["enroll", "activate"]);
				// The old inventory scope never completes the new lifecycle.
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				expect(await t.as("alice").activate({ idempotencyKey: "readmit-2" })).toMatchObject({
					status: "activated",
				});
				expect(t.admission()).toMatchObject({ state: "active", policy_generation: "2" });
			} finally {
				await t.close();
			}
		}, 60_000);

		test("inventory invalidation: a lifecycle/epoch change restarts the server-owned progress", async () => {
			const t = await setup(driver);
			try {
				expect(await t.as("alice").enroll({ idempotencyKey: "e" })).toMatchObject({
					status: "enrolled",
				});
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				const scope = (t.inventory() as { scope_digest: string }).scope_digest;
				// A policy change ⇒ stale tuple: the job does not scan under it (readmit first).
				await publish(t.store, policy2);
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({
					status: "inventory_incomplete",
				});
				expect(await t.as("alice").activate({ idempotencyKey: "a" })).toEqual({
					status: "inventory_incomplete",
				});
				expect(t.inventory()).toBeNull();
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				expect((t.inventory() as { scope_digest: string }).scope_digest).not.toBe(scope);
			} finally {
				await t.close();
			}
		}, 60_000);

		test("confirmation: only a repeated server detector quarantines; clean and repeated calls do not", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				t.db.run(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES (?, 'workspace', 'w1', NULL, NULL, 1, 1), (?, 'folder', 'f1', 'workspace', 'w1', 0, 1)`,
					[TENANT, TENANT],
				);
				t.seedLinkedResources();
				expect(
					await t.operations.confirmCorruption(TENANT, {
						kind: "walk",
						start: ref("folder", "f1"),
					}),
				).toEqual({
					status: "not_corrupt",
				});
				expect(
					await t.operations.confirmCorruption(TENANT, {
						kind: "heights",
						start: ref("folder", "f1"),
					}),
				).toEqual({ status: "not_corrupt" });
				expect(t.admission()).toMatchObject({ state: "active" });
				// A stale cached height (w1 below its child) is found by the heights detector only.
				t.db.run(`UPDATE main."${tables.link}" SET subtree_height = 0 WHERE resource_id = 'w1'`);
				const quarantined = await t.operations.confirmCorruption(TENANT, {
					kind: "heights",
					start: ref("folder", "f1"),
				});
				expect(quarantined).toMatchObject({ status: "quarantined" });
				expect(t.admission()).toMatchObject({
					state: "quarantined",
					resumes_state: "active",
					quarantine_reason: "height_below_child",
				});
				expect(
					await t.operations.confirmCorruption(TENANT, {
						kind: "walk",
						start: ref("folder", "f1"),
					}),
				).toEqual({ status: "already_quarantined" });
				// No actor API can trigger quarantine (no such method on the actor facade).
				expect(Object.keys(t.as("alice")).sort()).toEqual([
					"activate",
					"adoptBatch",
					"enroll",
					"enrollForAdoption",
					"previewPublishReadmission",
					"releaseQuarantine",
					"repairHeights",
					"structure",
				]);
			} finally {
				await t.close();
			}
		}, 60_000);

		test("verifier: verify-only never mutates; repair is cache-only; release to active writes J", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				const rows: string[] = ["(?, 'workspace', 'w1', NULL, NULL, 0, 1)"];
				const values: string[] = [TENANT];
				for (let index = 0; index < 70; index += 1) {
					rows.push("(?, 'folder', ?, 'workspace', 'w1', 0, 1)");
					values.push(TENANT, `f${String(index).padStart(2, "0")}`);
				}
				t.db.run(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ${rows.join(", ")}`,
					values,
				);
				t.seedLinkedResources();
				expect(
					await t.operations.confirmCorruption(TENANT, {
						kind: "heights",
						start: ref("folder", "f00"),
					}),
				).toMatchObject({ status: "quarantined" });
				const links = () =>
					t.db
						.query(
							`SELECT resource_id, subtree_height FROM main."${tables.link}" WHERE tenant_id = ? ORDER BY 1`,
						)
						.all(TENANT);
				const before = links();
				// Release runs ONE verify-only batch: 64 folder rows, committed as progress, no J.
				expect(await t.as("alice").releaseQuarantine({ idempotencyKey: "r" })).toEqual({
					status: "verifying",
				});
				expect(t.progress()).toMatchObject({
					pass: 1,
					cursor_resource_type: "folder",
					cursor_resource_id: "f63",
					changed_in_pass: 0,
					clean: 0,
				});
				// The next verify batch reaches w1's stale height: unavailable, rolled back unchanged.
				const saved = t.progress();
				await expectRefusal(t.as("alice").releaseQuarantine({ idempotencyKey: "r" }), "corrupt");
				expect(t.progress()).toEqual(saved);
				expect(links()).toEqual(before);
				// Core deny on release.
				expect(await t.as("rita").releaseQuarantine({ idempotencyKey: "r" })).toEqual({
					status: "denied",
				});
				// Height repair resumes the SAME pass at the saved cursor (cache only, H-CAS): the rest of
				// pass 1 repairs w1 (a changed pass ⇒ pass 2); pass 2 then scans unchanged ⇒ clean.
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repairing" });
				expect(t.progress()).toMatchObject({
					pass: 2,
					cursor_resource_type: null,
					changed_in_pass: 0,
				});
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repairing" });
				expect(t.progress()).toMatchObject({ pass: 2, cursor_resource_id: "f63", clean: 0 });
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repaired" });
				expect(t.progress()).toMatchObject({ pass: 2, clean: 1 });
				const repaired = links() as { resource_id: string; subtree_height: number }[];
				expect(repaired.find((row) => row.resource_id === "w1")?.subtree_height).toBe(1);
				expect(
					repaired
						.filter((row) => row.resource_id !== "w1")
						.every((row) => row.subtree_height === 0),
				).toBe(true);
				// Clean and current: release to active, progress deleted, J written; replay is stable.
				const released = await t.as("alice").releaseQuarantine({ idempotencyKey: "r" });
				expect(released).toMatchObject({ status: "released", state: "active" });
				const releasedHeader = t.admission();
				await expectRefusal(
					t.as("alice").activate({ idempotencyKey: "after-release" }),
					"lifecycle_mismatch",
				);
				expect(t.admission()).toEqual(releasedHeader);
				expect(t.admission()).toMatchObject({
					state: "active",
					resumes_state: null,
					quarantine_reason: null,
				});
				expect(t.progress()).toBeNull();
				expect(t.receipts().map((receipt) => receipt.result_kind)).toEqual([
					"enrolled",
					"activated",
					"released_active",
				]);
				expect(await t.as("alice").releaseQuarantine({ idempotencyKey: "r" })).toEqual(released);
			} finally {
				await t.close();
			}
		}, 120_000);

		test("verifier: stale H CAS refuses unchanged; lifecycle mismatch restarts at pass 1", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				const rows: string[] = ["(?, 'workspace', 'w1', NULL, NULL, 0, 1)"];
				const values: string[] = [TENANT];
				for (let index = 0; index < 70; index += 1) {
					rows.push("(?, 'folder', ?, 'workspace', 'w1', 0, 1)");
					values.push(TENANT, `f${String(index).padStart(2, "0")}`);
				}
				t.db.run(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ${rows.join(", ")}`,
					values,
				);
				t.seedLinkedResources();
				await t.operations.confirmCorruption(TENANT, {
					kind: "heights",
					start: ref("folder", "f00"),
				});
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repairing" });
				const saved = t.progress();
				expect(saved).toMatchObject({ pass: 1, cursor_resource_id: "f63" });
				expect(String(saved?.h_revision)).toBe(String(t.hRevision()));
				// Another H advance between batches: H-revision-only mismatch ⇒ refuse unchanged.
				t.db.run(
					`UPDATE main."${tables.hierarchyTenant}" SET revision = revision + 1 WHERE tenant_id = ?`,
					[TENANT],
				);
				await expectRefusal(t.as("alice").repairHeights(), "lifecycle_mismatch");
				expect(t.progress()).toEqual(saved);
				// An epoch/lifecycle mismatch discards it and restarts at pass 1 from the first row.
				t.db.run(
					`UPDATE main."${tables.verifierProgress}" SET lifecycle_generation = 1 WHERE tenant_id = ?`,
					[TENANT],
				);
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repairing" });
				expect(t.progress()).toMatchObject({ pass: 1, cursor_resource_id: "f63" });
				expect(String(t.progress()?.lifecycle_generation)).toBe(String(t.admission()?.lifecycle));
			} finally {
				await t.close();
			}
		}, 120_000);

		test("release to building after a policy change while quarantined; structural defect stays unavailable", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				t.db.run(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES (?, 'workspace', 'w1', NULL, NULL, 0, 1), (?, 'folder', 'f1', 'workspace', 'w1', 0, 1)`,
					[TENANT, TENANT],
				);
				t.seedLinkedResources();
				await t.operations.confirmCorruption(TENANT, {
					kind: "heights",
					start: ref("folder", "f1"),
				});
				await publish(t.store, policy2);
				while ((await t.as("alice").repairHeights()).status !== "repaired");
				const released = await t.as("alice").releaseQuarantine({ idempotencyKey: "r" });
				expect(released).toMatchObject({ status: "released", state: "building" });
				expect(t.admission()).toMatchObject({
					state: "building",
					receipt_digest: null,
					inheriting_types: "[]",
					quarantine_reason: null,
				});
				expect(t.receipts().at(-1)).toMatchObject({
					operation: "release",
					result_kind: "released_building",
				});
				// A structural parent defect: the verifier never repairs it; release stays unavailable.
				t.insertOrphan("orphan");
				t.seedLinkedResources();
				await t.operations.confirmCorruption(TENANT, {
					kind: "walk",
					start: ref("folder", "orphan"),
				});
				expect(t.admission()).toMatchObject({ state: "quarantined", resumes_state: "building" });
				await expectRefusal(t.as("alice").repairHeights(), "corrupt");
				await expectRefusal(t.as("alice").releaseQuarantine({ idempotencyKey: "r2" }), "corrupt");
				expect(t.admission()).toMatchObject({ state: "quarantined" });
			} finally {
				await t.close();
			}
		}, 120_000);

		test("public epoch rotation enforces coordinator history, scope and both lease boundaries", async () => {
			const fx = await setup(driver, undefined, true);
			try {
				await fx.activateTenant();
				const next = publicControl((await fx.deployment("epoch-2")).options);
				await exerciseEpochRotation(
					TENANT,
					(provider) => rotateSqliteHierarchyEpoch(next, TENANT, provider),
					async () => fx.admission()?.authority_epoch,
				);
			} finally {
				await fx.close();
			}
		}, 120_000);
		test("operator epoch rotation: inverted epoch rule, no J, receipts kept, quarantine retained", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				// Equal epoch ⇒ no-op (rolled back, nothing changes).
				const active = t.admission();
				expect(await t.operations.rotateAuthorityEpoch(TENANT)).toEqual({ status: "noop" });
				expect(t.admission()).toEqual(active);
				const next = await t.deployment("epoch-2");
				const operations = sqliteHierarchyControlOperations(next.control);
				if (!operations) throw new Error("missing operations");
				// Normal actor APIs never rotate: the new deployment's actor calls refuse the old epoch.
				await expectRefusal(
					t.as("alice", next.control).activate({ idempotencyKey: "x" }),
					"epoch_mismatch",
				);
				const rotated = await operations.rotateAuthorityEpoch(TENANT);
				expect(rotated).toMatchObject({ status: "rotated" });
				expect(t.admission()).toMatchObject({
					state: "building",
					authority_epoch: "epoch-2",
					last_admitted_receipt_digest: null,
					last_admitted_lifecycle_generation: null,
					receipt_digest: null,
					inheriting_types: "[]",
				});
				expect(t.inventory()).toBeNull();
				// Receipts are epoch-scoped history: kept, and never replay under the new epoch.
				expect(t.receipts().map((receipt) => receipt.authority_epoch)).toEqual([EPOCH, EPOCH]);
				expect(
					await t.as("alice", next.control).activate({ idempotencyKey: "activate-1" }),
				).toEqual({
					status: "conflict",
				});
				// The old deployment is closed by the epoch.
				await expectRefusal(t.as("alice").activate({ idempotencyKey: "y" }), "epoch_mismatch");
				// A quarantined tenant stays quarantined with resumes=building.
				t.insertOrphan("orphan");
				t.seedLinkedResources();
				await operations.confirmCorruption(TENANT, {
					kind: "walk",
					start: ref("folder", "orphan"),
				});
				const third = await t.deployment("epoch-3");
				const thirdOperations = sqliteHierarchyControlOperations(third.control);
				expect(await thirdOperations?.rotateAuthorityEpoch(TENANT)).toMatchObject({
					status: "rotated",
				});
				expect(t.admission()).toMatchObject({
					state: "quarantined",
					resumes_state: "building",
					authority_epoch: "epoch-3",
				});
			} finally {
				await t.close();
			}
		}, 120_000);

		test("J receipts are immutable in storage; malformed rows are closed corrupt", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				expect(() =>
					t.db.run(`UPDATE main."${tables.controlReceipt}" SET result_kind = 'enrolled'`),
				).toThrow("rolebook control receipts are immutable");
				expect(() =>
					t.db.run(
						`INSERT INTO main."${tables.controlReceipt}" (tenant_id, idempotency_key, operation, actor_digest, request_digest, authority_epoch, lifecycle_generation, result_kind, result_digest, created_at)
VALUES (?, 'bad', 'enroll', 'sha256:x', 'sha256:x', 'e', 1, 'activated', 'sha256:x', '2026-01-01T00:00:00.000Z')`,
						[TENANT],
					),
				).toThrow();
				// Malformed persisted J coverage lives in the isolated shadow-relation test below:
				// the production J trigger/constraints are never altered here.
				// The explicit J cleanup primitive (session I/O only) deletes exactly the tenant's rows.
				await withImmediateRetry(t.executor, (tx) =>
					sqliteControlSession(tx, tables).deleteControlReceipts(TENANT),
				);
				expect(t.receipts()).toEqual([]);
			} finally {
				await t.close();
			}
		}, 60_000);

		test("§A malformed persisted J (isolated test-owned shadow relation) is closed malformed, never a miss or a replay", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				// TEST-OWNED shadow J relation: the production J columns, no PK/CHECK/trigger, so malformed
				// rows can be stored WITHOUT touching the production J table's enforcement.
				const SHADOW = "c1_test_shadow_control_receipt";
				t.db
					.run(`CREATE TABLE main."${SHADOW}" (tenant_id, idempotency_key, operation, actor_digest, request_digest,
  authority_epoch, lifecycle_generation, result_kind, result_digest, created_at)`);
				const shadowTables = Object.freeze({ ...tables, controlReceipt: SHADOW });
				const copy = (key: string, overrides: Record<string, unknown>) => {
					const base = t.db
						.query(
							`SELECT * FROM main."${tables.controlReceipt}" WHERE idempotency_key = 'activate-1'`,
						)
						.get() as Record<string, unknown>;
					const row: Record<string, unknown> = { ...base, idempotency_key: key, ...overrides };
					t.db.run(`INSERT INTO main."${SHADOW}" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
						row.tenant_id,
						row.idempotency_key,
						row.operation,
						row.actor_digest,
						row.request_digest,
						row.authority_epoch,
						row.lifecycle_generation,
						row.result_kind,
						row.result_digest,
						row.created_at,
					] as never);
				};
				const read = (key: string) =>
					withImmediateRetry(t.executor, (tx) =>
						sqliteControlSession(tx, shadowTables).readControlReceipt(TENANT, key),
					);
				// Control: an exact copy of a real committed receipt decodes (the shadow is equivalent).
				copy("valid", {});
				expect(await read("valid")).toMatchObject({
					idempotencyKey: "valid",
					operation: "activate",
					resultKind: "activated",
				});
				expect(await read("absent")).toBeUndefined();
				const cases: [string, Record<string, unknown>][] = [
					["actor digest", { actor_digest: "sha256:x" }],
					["request digest uppercase", { request_digest: `sha256:${"A".repeat(64)}` }],
					["result digest type", { result_digest: 7 }],
					["operation", { operation: "rotate" }],
					["result kind", { result_kind: "released" }],
					["lifecycle zero", { lifecycle_generation: 0 }],
					["lifecycle text", { lifecycle_generation: "abc" }],
					["epoch empty", { authority_epoch: "" }],
					["epoch type", { authority_epoch: 5 }],
					["created_at", { created_at: "yesterday" }],
					["created_at type", { created_at: 1 }],
				];
				for (const [name, overrides] of cases) {
					copy(name, overrides);
					expect({ name, read: await read(name) }).toEqual({ name, read: "malformed" });
				}
				// Duplicate rows for one key (the production PK forbids it; the shadow does not).
				copy("dup", {});
				copy("dup", {});
				expect(await read("dup")).toBe("malformed");
				// The production J relation's enforcement is untouched by all of the above.
				expect(
					t.db
						.query(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`)
						.all(tables.controlReceipt),
				).toEqual([{ name: `${tables.controlReceipt}_refuse_update` }]);
				expect(() =>
					t.db.run(`UPDATE main."${tables.controlReceipt}" SET result_kind = 'enrolled'`),
				).toThrow("rolebook control receipts are immutable");
			} finally {
				await t.close();
			}
		}, 60_000);

		test("§B Q3: J history is preserved byte-for-byte across readmit, release and rotation; progress is removed on each reset", async () => {
			const t = await setup(driver);
			try {
				await t.activateTenant();
				const jRows = () =>
					t.db
						.query(
							`SELECT * FROM main."${tables.controlReceipt}" WHERE tenant_id = ? ORDER BY idempotency_key`,
						)
						.all(TENANT) as Record<string, unknown>[];
				const seedProgress = () => {
					const lifecycle = String(t.admission()?.lifecycle);
					t.db.run(
						`INSERT INTO main."${tables.verifierProgress}" (tenant_id, authority_epoch, lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision, clean) VALUES (?, ?, ?, 2, 'folder', 'f0', 1, ?, 0)`,
						[TENANT, String(t.admission()?.authority_epoch), lifecycle, String(t.hRevision())],
					);
					expect(t.progress()).not.toBeNull();
				};
				const kept = (before: Record<string, unknown>[]) => {
					const after = new Map(jRows().map((row) => [row.idempotency_key, row]));
					for (const row of before) expect(after.get(row.idempotency_key)).toEqual(row);
				};
				// Readmit (lifecycle/scope invalidation): progress removed, J history unchanged, A's
				// receipt digest cleared without erasing J.
				let before = jRows();
				seedProgress();
				await publish(t.store, policy2);
				expect(await t.as("alice").activate({ idempotencyKey: "readmit" })).toEqual({
					status: "inventory_incomplete",
				});
				expect(t.progress()).toBeNull();
				expect(t.admission()).toMatchObject({ receipt_digest: null });
				kept(before);
				expect(jRows()).toHaveLength(before.length);
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				expect(await t.as("alice").activate({ idempotencyKey: "activate-2" })).toMatchObject({
					status: "activated",
				});
				// Release: progress removed, every earlier J row unchanged, one release row added.
				t.db.run(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES (?, 'workspace', 'w1', NULL, NULL, 0, 1), (?, 'folder', 'f1', 'workspace', 'w1', 0, 1)`,
					[TENANT, TENANT],
				);
				t.seedLinkedResources();
				expect(
					await t.operations.confirmCorruption(TENANT, {
						kind: "heights",
						start: ref("folder", "f1"),
					}),
				).toMatchObject({ status: "quarantined" });
				before = jRows();
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repairing" });
				expect(await t.as("alice").repairHeights()).toEqual({ status: "repaired" });
				expect(t.progress()).not.toBeNull();
				expect(await t.as("alice").releaseQuarantine({ idempotencyKey: "release" })).toMatchObject({
					status: "released",
				});
				expect(t.progress()).toBeNull();
				kept(before);
				expect(jRows()).toHaveLength(before.length + 1);
				// Rotation: progress removed, J never re-keyed (old rows keep their epoch), no J written.
				before = jRows();
				seedProgress();
				const next = await t.deployment("epoch-2");
				expect(
					await sqliteHierarchyControlOperations(next.control)?.rotateAuthorityEpoch(TENANT),
				).toMatchObject({
					status: "rotated",
				});
				expect(t.progress()).toBeNull();
				kept(before);
				expect(jRows()).toHaveLength(before.length);
				expect(new Set(jRows().map((row) => row.authority_epoch))).toEqual(new Set([EPOCH]));
			} finally {
				await t.close();
			}
		}, 120_000);

		test("§C Q4: enrolledTypes are the canonical captured command types, immutable across readmit/rotation; inheriting is derived", async () => {
			const t = await setup(driver);
			try {
				const enrolledTypes = () =>
					t.db
						.query(`SELECT enrolled_types FROM main."${tables.admission}" WHERE tenant_id = ?`)
						.get(TENANT) as { enrolled_types: string } | null;
				expect(await t.as("alice").enroll({ idempotencyKey: "e" })).toMatchObject({
					status: "enrolled",
				});
				const canonical = '["document","folder","workspace"]';
				expect(enrolledTypes()).toEqual({ enrolled_types: canonical });
				expect(t.admission()).toMatchObject({ inheriting_types: "[]" });
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				const scope = (t.inventory() as { scope_digest: string }).scope_digest;
				expect(scope).toMatch(/^sha256:[0-9a-f]{64}$/);
				expect(await t.as("alice").activate({ idempotencyKey: "a" })).toMatchObject({
					status: "activated",
				});
				// Activation persists the derived inheriting set (= the enrolled set), never a caller list.
				expect(t.admission()).toMatchObject({ inheriting_types: canonical });
				await publish(t.store, policy2);
				expect(await t.as("alice").activate({ idempotencyKey: "r" })).toEqual({
					status: "inventory_incomplete",
				});
				expect(t.admission()).toMatchObject({ inheriting_types: "[]" });
				expect(enrolledTypes()).toEqual({ enrolled_types: canonical });
				// The re-run inventory binds a NEW scope (new lifecycle/policy), never the old digest.
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				expect((t.inventory() as { scope_digest: string }).scope_digest).not.toBe(scope);
				const next = await t.deployment("epoch-2");
				expect(
					await sqliteHierarchyControlOperations(next.control)?.rotateAuthorityEpoch(TENANT),
				).toMatchObject({
					status: "rotated",
				});
				expect(enrolledTypes()).toEqual({ enrolled_types: canonical });
				expect(t.admission()).toMatchObject({ inheriting_types: "[]" });
			} finally {
				await t.close();
			}
		}, 120_000);

		test("§D Q5: the bootstrap singleton proof — 0/1/2 rows, malformed id, relation/column mismatch, replacement — rolls back fully", async () => {
			const t = await setup(driver);
			try {
				const untouched = () => {
					expect(t.admission()).toBeNull();
					expect(t.barrier()?.mark ?? null).toBeNull();
					expect(t.receipts()).toEqual([]);
					expect(t.hRevision()).toBeUndefined();
				};
				// Zero rows.
				t.db.run("DELETE FROM tenant_admin");
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "k0" }), "corrupt");
				untouched();
				// Two rows (never an arbitrary first row).
				t.db.run(
					`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1'), (?, 'admin2', 'v1', '1')`,
					[TENANT, TENANT],
				);
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "k2" }), "corrupt");
				untouched();
				// Exactly one row with a malformed id (beyond the opaque-id bound).
				t.db.run("DELETE FROM tenant_admin");
				t.db.run(
					`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, ?, 'v1', '1')`,
					[TENANT, "x".repeat(129)],
				);
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "km" }), "corrupt");
				untouched();
				// Exactly one row with a malformed incarnation (never accepted as a current incarnation).
				t.db.run("DELETE FROM tenant_admin");
				t.db.run(
					`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '')`,
					[TENANT],
				);
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "ki" }), "corrupt");
				untouched();
				// Descriptor column mismatch (the captured idColumn no longer exists): typed refusal.
				t.db.run("DELETE FROM tenant_admin");
				t.db.run("ALTER TABLE tenant_admin RENAME COLUMN id TO renamed_id");
				t.db.run(
					`INSERT INTO tenant_admin (workspace_id, renamed_id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
					[TENANT],
				);
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "kc" }), "profile_mismatch");
				untouched();
				t.db.run("ALTER TABLE tenant_admin RENAME COLUMN renamed_id TO id");
				// Descriptor relation mismatch (the captured relation is gone): typed refusal.
				t.db.run("ALTER TABLE tenant_admin RENAME TO tenant_admin_moved");
				await expectRefusal(t.as("alice").enroll({ idempotencyKey: "kr" }), "profile_mismatch");
				untouched();
				t.db.run("ALTER TABLE tenant_admin_moved RENAME TO tenant_admin");
				// Exactly one valid row: enrolled with that row's id and CURRENT incarnation.
				t.db.run("UPDATE tenant_admin SET incarnation = '7'");
				expect(await t.as("alice").enroll({ idempotencyKey: "k1" })).toMatchObject({
					status: "enrolled",
				});
				expect(
					t.db
						.query(
							`SELECT bootstrap_type, bootstrap_id, bootstrap_incarnation FROM main."${tables.admission}" WHERE tenant_id = ?`,
						)
						.get(TENANT),
				).toEqual({
					bootstrap_type: "tenant_admin",
					bootstrap_id: "admin",
					bootstrap_incarnation: "7",
				});
				// Replacement (incarnation change) before activation: refused, admission stays building,
				// no activation receipt.
				expect(await t.operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
				t.db.run("UPDATE tenant_admin SET incarnation = '8'");
				await expectRefusal(t.as("alice").activate({ idempotencyKey: "a" }), "corrupt");
				expect(t.admission()).toMatchObject({ state: "building", receipt_digest: null });
				expect(t.receipts().map((row) => row.operation)).toEqual(["enroll"]);
			} finally {
				await t.close();
			}
		}, 60_000);
	},
);

describe("C1 SQLite control construction and boundary proofs", () => {
	test("(1)+(2) lookalike issuers, foreign bootstrap/profile/epoch/configuration fail before actor entry", async () => {
		const t = await setup("bun");
		try {
			const options = t.primary.options as Record<string, unknown>;
			// A second, distinct projection on one command type: lookalike issuer objects.
			const other = await t.deployment(EPOCH, {}, "folder");
			expect(() => createSqliteHierarchyControl(other.options)).toThrow(
				"Hierarchy read configurations must agree with the command facade",
			);
			const foreignBootstrap = createSqliteBootstrapIntegrity({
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
			for (const override of [
				{ bootstrap: foreignBootstrap },
				{ authorityEpoch: "epoch-other" },
				{ configurationGeneration: "config-2#cmd-0" },
				{ commands: { ...commandMap, bootstrap: { ...commandMap.bootstrap, type: "workspace" } } },
			])
				expect(() => createSqliteHierarchyControl({ ...options, ...override } as never)).toThrow(
					TypeError,
				);
			// The shared exact issuer object is accepted.
			expect(isSqliteHierarchyControl(createSqliteHierarchyControl(t.primary.options))).toBe(true);
		} finally {
			await t.close();
		}
	}, 60_000);

	test("(3) control and structure observe the same issuer, bootstrap, profile, configuration and epoch objects", async () => {
		const t = await setup("bun");
		try {
			const control = t.control;
			const authority = sqliteHierarchyControlAuthorityOf(control);
			if (!authority) throw new Error("missing authority");
			// The structure path's command facade was built from the SAME capture object.
			const structure = t.as("alice").structure;
			expect(Object.keys(structure).sort()).toEqual(["create", "delete", "move"]);
			const backend = authority.backendFor({} as never);
			expect(backend.issuer).toBe(authority.commandIssuer);
			expect(backend.issuer.fences).toBe(authority.commandIssuer.fences);
			expect(authority.bootstrap as unknown).toBe(
				(t.primary.options as { bootstrap: unknown }).bootstrap,
			);
			expect(authority.configuration).toBe(control.configuration);
			expect(authority.authorityEpoch).toBe(EPOCH);
			expect(authority.controlTables.profileId).toBe(tables.profileId);
			// The command facade the control delegates to was built from this SAME capture object.
			const commands = sqliteHierarchyControlCommandsOf(control);
			if (!commands) throw new Error("missing commands");
			expect(sqliteHierarchyAuthorityOf(commands)).toBe(authority);
		} finally {
			await t.close();
		}
	}, 60_000);

	test("(4) a successful control action uses one clock/runtime/provider and no P lock", async () => {
		const t = await setup("bun");
		try {
			await t.activateTenant();
			// P (principal generation rows) is never touched by lifecycle operations.
			expect(
				t.db.query(`SELECT COUNT(*) AS n FROM main."${tables.principalGeneration}"`).get(),
			).toEqual({ n: 0 });
			// The receipt timestamp is the single transaction clock instant (canonical ms UTC).
			for (const row of t.db
				.query(`SELECT created_at FROM main."${tables.controlReceipt}"`)
				.all() as { created_at: string }[])
				expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		} finally {
			await t.close();
		}
	}, 60_000);

	test("(5) the held factories are not package-root accessible; the fixture enroll is not on the facade", async () => {
		const root = packageRoot as Record<string, unknown>;
		// sharing.inheritance/1: the root exports only the guarded wrapper, which refuses a definition
		// whose hierarchy command types did not opt in to inheritance; never the held factory itself.
		expect(typeof root.createSqliteHierarchyControl).toBe("function");
		expect(root.createSqliteHierarchyControl).not.toBe(createSqliteHierarchyControl);
		for (const name of [
			"createSqliteHierarchyCommands",
			"createSqliteHierarchyStore",
			"captureSqliteHierarchyAuthority",
			"sqliteHierarchyControlOperations",
		])
			expect({ name, exported: name in root }).toEqual({ name, exported: false });
		const t = await setup("bun");
		try {
			const facade = t.control as Record<string, unknown>;
			expect(Object.keys(facade).sort()).toEqual(["configuration", "forTenant"]);
			const operations = t.operations as unknown as Record<string, unknown>;
			expect(Object.keys(operations).sort()).toEqual([
				"confirmCorruption",
				"rotateAuthorityEpoch",
				"runInventoryBatch",
			]);
			expect(sqliteHierarchyAuthorityOf(t.control)).toBeUndefined();
		} finally {
			await t.close();
		}
	}, 60_000);
});

describe.each(["bun", "libsql", "worker"] as const)(
	"C1 §E SQLite first-party read-detector confirmation (%s)",
	(driver) => {
		/** Active tenant with a root workspace w9 created through the command path (owner alice). */
		const prepare = async () => {
			const capture = errorReferenceCapture();
			const t = await setup(driver, capture);
			await t.activateTenant();
			expect(
				await t.as("alice").structure.create({
					resource: ref("workspace", "w9"),
					parent: null,
					occurredAt: new Date(),
					createResource: async (tx) => {
						await tx.query(
							`INSERT INTO workspace (workspace_id, id, version, visibility) VALUES (?, 'w9', 'v1', 'private')`,
							[TENANT],
						);
						return "applied";
					},
				}),
			).toMatchObject({ status: "applied" });
			const reader = (actor = "alice") =>
				t.primary.sharing.forTenant({ tenantId: TENANT, actor: user(actor) });
			const readW9 = () =>
				reader().authorize({ resource: { type: "workspace", id: "w9" }, action: "read" } as never);
			/** A structural defect: w9 points at a (non-existent) parent an edge never allows. */
			const breakLink = () => {
				t.db.run("PRAGMA foreign_keys=OFF");
				t.db.run(
					`UPDATE main."${tables.link}" SET parent_type = 'workspace', parent_id = 'ghost' WHERE tenant_id = ? AND resource_id = 'w9'`,
					[TENANT],
				);
				t.db.run("PRAGMA foreign_keys=ON");
			};
			const fixLink = () =>
				t.db.run(
					`UPDATE main."${tables.link}" SET parent_type = NULL, parent_id = NULL WHERE tenant_id = ? AND resource_id = 'w9'`,
					[TENANT],
				);
			const mark = () => t.sqlTrace.statements.length;
			const since = (at: number) => t.sqlTrace.statements.slice(at);
			/** Transaction segments (BEGIN … COMMIT/ROLLBACK) of the adapter connection since `at`. */
			const segments = (at: number) => {
				const out: { begin: string; end: string; body: string[]; from: number }[] = [];
				let current: { begin: string; end: string; body: string[]; from: number } | undefined;
				for (const [index, sql] of since(at).entries()) {
					if (sql.startsWith("BEGIN")) current = { begin: sql, end: "", body: [], from: index };
					else if ((sql === "COMMIT" || sql === "ROLLBACK") && current) {
						out.push({ ...current, end: sql });
						current = undefined;
					} else current?.body.push(sql);
				}
				return out;
			};
			const barrierX = (sql: string) =>
				sql.startsWith(`UPDATE "main"."${tables.barrier}" SET revision = revision + 1`);
			const chainRead = (sql: string) => sql.startsWith("WITH RECURSIVE chain");
			/** Control transactions: B X (a real barrier revision UPDATE) and no inherited chain read. */
			const confirmations = (at: number) =>
				segments(at).filter(
					(segment) => segment.body.some(barrierX) && !segment.body.some(chainRead),
				);
			/** Runs `act` (admin connection) at the failing read's own ROLLBACK, before any confirmation. */
			const atReadRollback = (act: () => void) => {
				let sawChain = false;
				t.sqlTrace.hook = (sql) => {
					if (chainRead(sql)) sawChain = true;
					else if (sawChain && sql === "ROLLBACK") {
						t.sqlTrace.hook = undefined;
						act();
					}
				};
			};
			/**
			 * One outward call: the sentinel is reset first; the caught rejection must be EXACTLY the
			 * one tagged error object the confirmer received (reference identity, not stack text).
			 */
			const sameError = async (call: () => Promise<unknown>) => {
				capture.reset();
				const caught = await refused(call());
				expect(capture.saved()).toHaveLength(1);
				expect(caught).toBe(capture.saved()[0]);
				return caught;
			};
			return {
				t,
				sameError,
				reader,
				readW9,
				breakLink,
				fixLink,
				mark,
				segments,
				confirmations,
				atReadRollback,
				chainRead,
				barrierX,
			};
		};
		const refused = async (promise: Promise<unknown>) =>
			promise.then(
				() => {
					throw new Error("expected a refusal");
				},
				(error: unknown) => error,
			);

		test("a normal enrolled read succeeds and allocates no confirmation transaction", async () => {
			const { t, readW9, mark, confirmations } = await prepare();
			try {
				const at = mark();
				expect(await readW9()).toMatchObject({ allowed: true });
				if (driver === "bun") expect(confirmations(at)).toEqual([]);
				expect(t.admission()).toMatchObject({ state: "active" });
			} finally {
				await t.close();
			}
		}, 60_000);

		test("a repeated structural finding quarantines in a FRESH transaction after the read's transaction closed; the read keeps its corrupt error", async () => {
			const { t, sameError, readW9, breakLink, mark, segments, confirmations, chainRead } =
				await prepare();
			try {
				breakLink();
				const at = mark();
				const error = await sameError(readW9);
				expect(error).toBeInstanceOf(HierarchyUnavailableError);
				expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				// The fresh confirmation transaction quarantined from its OWN repeated detection.
				expect(t.admission()).toMatchObject({
					state: "quarantined",
					resumes_state: "active",
					quarantine_reason: "edge_not_allowed",
				});
				if (driver === "bun") {
					// Trace identity: the failing read is its own BEGIN DEFERRED … ROLLBACK segment; the
					// ONE confirmation is a DISTINCT later BEGIN IMMEDIATE … COMMIT segment taking B X.
					const read = segments(at).filter((segment) => segment.body.some(chainRead));
					const confirm = confirmations(at);
					expect(read).toHaveLength(1);
					expect(read[0]).toMatchObject({ begin: "BEGIN DEFERRED", end: "ROLLBACK" });
					expect(confirm).toHaveLength(1);
					expect(confirm[0]).toMatchObject({ begin: "BEGIN IMMEDIATE", end: "COMMIT" });
					expect(confirm[0]?.from ?? -1).toBeGreaterThan(read[0]?.from ?? Number.MAX_SAFE_INTEGER);
				}
				// Only a LATER read observes the quarantine.
				await expectRefusal(readW9(), "quarantined");
			} finally {
				await t.close();
			}
		}, 60_000);

		if (driver === "bun")
			test("a transient first finding (clean in the fresh transaction) never quarantines", async () => {
				const { t, sameError, readW9, breakLink, fixLink, mark, confirmations, atReadRollback } =
					await prepare();
				try {
					breakLink();
					// Repair at the failing read's own ROLLBACK (it already observed the defect): the
					// later fresh confirmation transaction sees a clean chain.
					atReadRollback(fixLink);
					const at = mark();
					expect(await sameError(readW9)).toMatchObject({ reason: "corrupt" });
					expect(confirmations(at)).toHaveLength(1);
					expect(t.admission()).toMatchObject({ state: "active", quarantine_reason: null });
					expect(await readW9()).toMatchObject({ allowed: true });
				} finally {
					await t.close();
				}
			}, 60_000);

		if (driver === "bun")
			test("a confirmation failure is swallowed: the read still rejects with its own corrupt error", async () => {
				const { t, sameError, readW9, breakLink, mark, segments, barrierX, atReadRollback } =
					await prepare();
				try {
					breakLink();
					// TEST-ONLY: make the later fresh confirmation fail (epoch mismatch) by changing A at
					// the failing read's own ROLLBACK.
					atReadRollback(() =>
						t.db.run(
							`UPDATE main."${tables.admission}" SET authority_epoch = 'epoch-other' WHERE tenant_id = ?`,
							[TENANT],
						),
					);
					const at = mark();
					const error = await sameError(readW9);
					expect(error).toBeInstanceOf(HierarchyUnavailableError);
					expect(error).toMatchObject({ reason: "corrupt" });
					// The ONE confirmation attempt ran and failed closed (rolled back, no quarantine).
					expect(
						segments(at)
							.filter((segment) => segment.body.some(barrierX))
							.map((segment) => `${segment.begin}/${segment.end}`),
					).toEqual(["BEGIN IMMEDIATE/ROLLBACK"]);
					expect(t.admission()).toMatchObject({ state: "active", authority_epoch: "epoch-other" });
				} finally {
					await t.close();
				}
			}, 60_000);

		test("a non-structural unavailable reason (policy change) never confirms or quarantines", async () => {
			const { t, readW9, mark, confirmations } = await prepare();
			try {
				await publish(t.store, policy2);
				const at = mark();
				await expectRefusal(readW9(), "policy_incompatible");
				if (driver === "bun") expect(confirmations(at)).toEqual([]);
				expect(t.admission()).toMatchObject({ state: "active" });
			} finally {
				await t.close();
			}
		}, 60_000);

		if (driver === "bun")
			test("listing refuses before any batch read (no confirmation); a nested command read never uses the read bridge", async () => {
				const { t, reader, breakLink, mark, confirmations } = await prepare();
				try {
					expect(
						await t.as("alice").structure.create({
							resource: ref("workspace", "w8"),
							parent: null,
							occurredAt: new Date(),
							createResource: async (tx) => {
								await tx.query(
									`INSERT INTO workspace (workspace_id, id, version, visibility) VALUES (?, 'w8', 'v1', 'private')`,
									[TENANT],
								);
								return "applied";
							},
						}),
					).toMatchObject({ status: "applied" });
					breakLink();
					t.db.run("PRAGMA foreign_keys=OFF");
					t.db.run(
						`UPDATE main."${tables.link}" SET parent_type = 'workspace', parent_id = 'ghost' WHERE tenant_id = ? AND resource_id = 'w8'`,
						[TENANT],
					);
					t.db.run("PRAGMA foreign_keys=ON");
					let at = mark();
					const listing = await refused(
						reader().listAccessible({ type: "workspace", action: "read", limit: 10 } as never),
					);
					expect(listing).toBeInstanceOf(Error);
					// In this fixture the SQLite listing is refused by capability BEFORE any adapter batch
					// read, so no tag exists and no confirmation runs. The adapter `readAccessBatch` route
					// (one original error, exactly one fresh confirmation) is proven by the RC2 owning test
					// on every driver below.
					expect(listing).toMatchObject({ reason: "capability_missing" });
					expect(confirmations(at)).toEqual([]);
					// A command over the corrupt row: only the command runner's own (pre-existing)
					// rollback-then-confirm path may run — never an additional read-bridge confirmation.
					const fresh = await prepare();
					try {
						fresh.breakLink();
						at = fresh.mark();
						await refused(
							fresh.t.as("alice").structure.delete({
								resource: ref("workspace", "w9"),
								expectedResourceVersion: "v1",
								expectedSharingRevision: "1",
								idempotencyKey: "del",
								idempotencyFingerprint: "del",
								occurredAt: new Date(),
								deleteResource: async () => "applied",
							} as never),
						);
						const control = fresh
							.segments(at)
							.filter((segment) => segment.body.some(fresh.barrierX))
							.map((segment) => `${segment.begin}/${segment.end}`);
						// Exactly ONE control transaction: the command runner's own pre-existing
						// rollback-then-confirm (its command transaction takes only B S). No read-bridge one.
						expect(control).toEqual(["BEGIN IMMEDIATE/COMMIT"]);
						expect(fresh.t.admission()).toMatchObject({ state: "quarantined" });
					} finally {
						await fresh.t.close();
					}
				} finally {
					await t.close();
				}
			}, 60_000);

		test("the actor facade and package root expose no confirmation route", async () => {
			const { t } = await prepare();
			try {
				expect(Object.keys(t.as("alice")).sort()).toEqual([
					"activate",
					"adoptBatch",
					"enroll",
					"enrollForAdoption",
					"previewPublishReadmission",
					"releaseQuarantine",
					"repairHeights",
					"structure",
				]);
				const root = packageRoot as Record<string, unknown>;
				for (const name of [
					"confirmAfterInheritedCorruption",
					"registerInheritedCorruptionConfirmation",
					"sqliteHierarchyControlOperations",
				])
					expect({ name, exported: name in root }).toEqual({ name, exported: false });
			} finally {
				await t.close();
			}
		}, 60_000);
	},
);

describe.each(["bun", "libsql", "worker"] as const)(
	"C1 RC1–RC3 SQLite read-origin confirmation, batch and receipt defenses (%s)",
	(driver) => {
		/**
		 * Active tenant; roots w9 (probed; alice owns it ⇒ read allowed) and w8, both via commands.
		 * `productionRegistration`: NO test capture is registered (no sentinel/accessor/delegate), so
		 * the facade's own `registerInheritedCorruptionConfirmation(..., confirmRead)` loop is the only
		 * registration for these adapters.
		 */
		const prepare = async ({ productionRegistration = false } = {}) => {
			const capture = errorReferenceCapture();
			const t = await setup(driver, productionRegistration ? undefined : capture);
			await t.activateTenant();
			for (const id of ["w9", "w8"])
				expect(
					await t.as("alice").structure.create({
						resource: ref("workspace", id),
						parent: null,
						occurredAt: new Date(),
						createResource: async (tx) => {
							await tx.query(
								`INSERT INTO workspace (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
								[TENANT, id],
							);
							return "applied";
						},
					}),
				).toMatchObject({ status: "applied" });
			const read = (id: string) =>
				t.primary.sharing
					.forTenant({ tenantId: TENANT, actor: user("alice") })
					.authorize({ resource: { type: "workspace", id }, action: "read" } as never);
			const admin = (sql: string, values: unknown[] = []) => {
				t.db.run("PRAGMA foreign_keys=OFF");
				t.db.run(sql, values as never);
				t.db.run("PRAGMA foreign_keys=ON");
			};
			const link = `main."${tables.link}"`;
			const removeLink = (id: string) =>
				admin(`DELETE FROM ${link} WHERE tenant_id = ? AND resource_id = ?`, [TENANT, id]);
			const insertRootLink = (id: string, height = 0) =>
				admin(
					`INSERT INTO ${link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES (?, 'workspace', ?, NULL, NULL, ?, 1)`,
					[TENANT, id, height],
				);
			const removeResource = (id: string) =>
				admin(`DELETE FROM workspace WHERE workspace_id = ? AND id = ?`, [TENANT, id]);
			/**
			 * Admin statement with SQLite foreign-key enforcement ON (verified, never toggled): the
			 * application row's dependants cascade by their own `ON DELETE CASCADE`; the hierarchy link
			 * has no FK to the application table, so it legally remains.
			 */
			const constrained = (sql: string, values: unknown[] = []) => {
				expect(t.db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
				t.db.run(sql, values as never);
			};
			const linkRow = (id: string) =>
				t.db
					.query(`SELECT parent_id FROM ${link} WHERE tenant_id = ? AND resource_id = ?`)
					.get(TENANT, id);
			const resourceRowOf = (id: string) =>
				t.db.query(`SELECT id FROM workspace WHERE workspace_id = ? AND id = ?`).get(TENANT, id);
			const reparent = (id: string, parent: string | null, height = 0) =>
				admin(
					`UPDATE ${link} SET parent_type = ?, parent_id = ?, subtree_height = ? WHERE tenant_id = ? AND resource_id = ?`,
					[parent === null ? null : "workspace", parent, height, TENANT, id],
				);
			const mark = () => t.sqlTrace.statements.length;
			const segments = (at: number) => {
				const out: { begin: string; end: string; body: string[]; from: number }[] = [];
				let current: { begin: string; end: string; body: string[]; from: number } | undefined;
				for (const [index, sql] of t.sqlTrace.statements.slice(at).entries()) {
					if (sql.startsWith("BEGIN")) current = { begin: sql, end: "", body: [], from: index };
					else if ((sql === "COMMIT" || sql === "ROLLBACK") && current) {
						out.push({ ...current, end: sql });
						current = undefined;
					} else current?.body.push(sql);
				}
				return out;
			};
			const barrierX = (sql: string) =>
				sql.startsWith(`UPDATE "main"."${tables.barrier}" SET revision = revision + 1`);
			const chainRead = (sql: string) => sql.startsWith("WITH RECURSIVE chain");
			const reads = (at: number) => segments(at).filter((s) => s.body.some(chainRead));
			const confirmations = (at: number) =>
				segments(at).filter((s) => s.body.some(barrierX) && !s.body.some(chainRead));
			/** `act` (admin connection) at the failing read's own ROLLBACK, before any confirmation. */
			const atReadRollback = (act: () => void) => {
				let sawChain = false;
				t.sqlTrace.hook = (sql) => {
					if (chainRead(sql)) sawChain = true;
					else if (sawChain && sql === "ROLLBACK") {
						t.sqlTrace.hook = undefined;
						act();
					}
				};
			};
			/** Exact settlement order: one read ROLLBACK, then ONE distinct confirmation segment. */
			const expectSettledThenConfirmed = (at: number, end: "COMMIT" | "ROLLBACK") => {
				const read = reads(at);
				const confirm = confirmations(at);
				expect(read.map((s) => s.end)).toEqual(["ROLLBACK"]);
				expect(confirm.map((s) => `${s.begin}/${s.end}`)).toEqual([`BEGIN IMMEDIATE/${end}`]);
				expect(confirm[0]?.from ?? -1).toBeGreaterThan(read[0]?.from ?? Number.MAX_SAFE_INTEGER);
			};
			/**
			 * The ORIGINAL first-read error of ONE outward call: the sentinel is reset first, exactly one
			 * confirmer callback saw a tagged error, and the caught rejection IS that object (reference
			 * identity); typed corrupt.
			 */
			const original = async (call: () => Promise<unknown>) => {
				capture.reset();
				const error = await call().then(
					() => {
						throw new Error("expected a refusal");
					},
					(caught: unknown) => caught,
				);
				expect(capture.saved()).toHaveLength(1);
				expect(error).toBe(capture.saved()[0]);
				expect(error).toBeInstanceOf(HierarchyUnavailableError);
				expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				return error;
			};
			return {
				t,
				capture,
				constrained,
				linkRow,
				resourceRowOf,
				read,
				removeLink,
				insertRootLink,
				removeResource,
				reparent,
				mark,
				segments,
				confirmations,
				atReadRollback,
				expectSettledThenConfirmed,
				original,
			};
		};

		test("RC1 read-walk repeated: physical row kept, link still absent ⇒ quarantined only by the fresh confirmation", async () => {
			const f = await prepare();
			try {
				f.removeLink("w9");
				const at = f.mark();
				await f.original(() => f.read("w9"));
				f.expectSettledThenConfirmed(at, "COMMIT");
				expect(f.t.admission()).toMatchObject({
					state: "quarantined",
					quarantine_reason: "missing_row",
				});
				await expectRefusal(f.read("w9"), "quarantined");
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 production registration (no sentinel/accessor/delegate): a repeated read-walk confirms through the facade's own registration ⇒ quarantined missing_row", async () => {
			const f = await prepare({ productionRegistration: true });
			try {
				f.removeLink("w9");
				const at = f.mark();
				const error = await f.read("w9").then(
					() => {
						throw new Error("expected a refusal");
					},
					(caught: unknown) => caught,
				);
				expect(error).toBeInstanceOf(HierarchyUnavailableError);
				expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				// One outer read ROLLBACK, then ONE later fresh confirmation COMMIT.
				f.expectSettledThenConfirmed(at, "COMMIT");
				expect(f.t.admission()).toMatchObject({
					state: "quarantined",
					quarantine_reason: "missing_row",
				});
				// The unregistered test capture never ran.
				expect(f.capture.saved()).toEqual([]);
				expect(f.capture.outcomes()).toEqual([]);
				await expectRefusal(f.read("w9"), "quarantined");
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-walk transient: the link restored before confirmation ⇒ not_corrupt, no quarantine", async () => {
			const f = await prepare();
			try {
				f.removeLink("w9");
				f.atReadRollback(() => f.insertRootLink("w9"));
				const at = f.mark();
				await f.original(() => f.read("w9"));
				f.expectSettledThenConfirmed(at, "ROLLBACK");
				expect(f.t.admission()).toMatchObject({ state: "active", quarantine_reason: null });
				expect(await f.read("w9")).toMatchObject({ allowed: true });
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-walk transient: removal makes it both-absent ⇒ not_corrupt, no quarantine", async () => {
			const f = await prepare();
			try {
				f.removeLink("w9");
				f.atReadRollback(() => f.removeResource("w9"));
				const at = f.mark();
				await f.original(() => f.read("w9"));
				f.expectSettledThenConfirmed(at, "ROLLBACK");
				expect(f.t.admission()).toMatchObject({ state: "active", quarantine_reason: null });
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-walk transient: link restored and physical row removed (link-present/physical-absent) ⇒ not_corrupt, no quarantine", async () => {
			const f = await prepare();
			try {
				// Original read-origin predicate while the physical row EXISTS: w9's link absent.
				f.removeLink("w9");
				expect(f.resourceRowOf("w9")).toEqual({ id: "w9" });
				// At the failing read's own ROLLBACK, with FK enforcement ON: restore the root link, then
				// delete the application row (its sharing dependants cascade; the link has no FK to it).
				f.atReadRollback(() => {
					f.constrained(
						`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES (?, 'workspace', 'w9', NULL, NULL, 0, 1)`,
						[TENANT],
					);
					f.constrained(`DELETE FROM workspace WHERE workspace_id = ? AND id = ?`, [TENANT, "w9"]);
				});
				const at = f.mark();
				// The public read's own typed corrupt result, by exact reference identity.
				await f.original(() => f.read("w9"));
				f.expectSettledThenConfirmed(at, "ROLLBACK");
				// The one fresh same-facade confirmation found NO repeat.
				expect(f.capture.outcomes()).toEqual([{ result: { status: "not_corrupt" } }]);
				expect(f.t.admission()).toMatchObject({ state: "active", quarantine_reason: null });
				// The constructed state: link present, physical row absent, no FK violation anywhere.
				expect(f.linkRow("w9")).toEqual({ parent_id: null });
				expect(f.resourceRowOf("w9")).toBeNull();
				expect(f.t.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-chain transient: link and row removed (both absent) ⇒ not_corrupt, no quarantine", async () => {
			const f = await prepare();
			try {
				f.reparent("w9", "w8");
				f.atReadRollback(() => {
					f.removeLink("w9");
					f.removeResource("w9");
				});
				const at = f.mark();
				await f.original(() => f.read("w9"));
				f.expectSettledThenConfirmed(at, "ROLLBACK");
				expect(f.t.admission()).toMatchObject({ state: "active", quarantine_reason: null });
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-chain changed predicate (edge_not_allowed@w9 becomes missing_row@w9 on f9's chain) ⇒ not_corrupt", async () => {
			const f = await prepare();
			try {
				// TEST-OWNED corruption state (admin connection): folder f9 (physical row + link) under
				// the command-created w9, and w9 (height 1) under w8 ⇒ f9's first chain predicate is
				// (edge_not_allowed, w9).
				f.t.db.run(
					`INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'f9', 'v1', 'private')`,
					[TENANT],
				);
				f.t.db.run(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES (?, 'folder', 'f9', 'workspace', 'w9', 0, 1)`,
					[TENANT],
				);
				f.reparent("w9", "w8", 1);
				// The changed (different) predicate on the SAME start: w9's link removed ⇒ missing_row@w9.
				f.atReadRollback(() => f.removeLink("w9"));
				const at = f.mark();
				await f.original(() =>
					f.t.primary.sharing
						.forTenant({ tenantId: TENANT, actor: user("alice") })
						.authorize({ resource: { type: "folder", id: "f9" }, action: "read" } as never),
				);
				f.expectSettledThenConfirmed(at, "ROLLBACK");
				expect(f.t.admission()).toMatchObject({ state: "active", quarantine_reason: null });
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-chain repeated (same invalid edge) ⇒ quarantined with the recorded predicate", async () => {
			const f = await prepare();
			try {
				f.reparent("w9", "w8");
				const at = f.mark();
				await f.original(() => f.read("w9"));
				f.expectSettledThenConfirmed(at, "COMMIT");
				expect(f.t.admission()).toMatchObject({
					state: "quarantined",
					quarantine_reason: "edge_not_allowed",
				});
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC1 read-chain undeclared ancestor (graph-valid folder→workspace chain, workspace removed from enrolled_types, folder still enrolled) ⇒ quarantined undeclared_type at the workspace", async () => {
			const f = await prepare();
			try {
				// TEST-OWNED, FK-enforced construction: folder f9 (physical row + link) under the
				// command-created root w9, whose subtree height becomes 1 ⇒ a graph-valid stored chain.
				f.constrained(
					`INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'f9', 'v1', 'private')`,
					[TENANT],
				);
				f.constrained(
					`INSERT INTO main."${tables.link}" (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES (?, 'folder', 'f9', 'workspace', 'w9', 0, 1)`,
					[TENANT],
				);
				f.constrained(
					`UPDATE main."${tables.link}" SET subtree_height = 1 WHERE tenant_id = ? AND resource_id = 'w9'`,
					[TENANT],
				);
				const readF9 = () =>
					f.t.primary.sharing
						.forTenant({ tenantId: TENANT, actor: user("alice") })
						.authorize({ resource: { type: "folder", id: "f9" }, action: "read" } as never);
				// Discriminating setup facts: target row + link, workspace parent row + root link, and
				// the declared graph edge folder→workspace.
				expect(resources.folder.parent).toBe("workspace");
				expect(
					f.t.db.query(`SELECT id FROM folder WHERE workspace_id = ? AND id = 'f9'`).get(TENANT),
				).toEqual({ id: "f9" });
				expect(
					f.t.db
						.query(
							`SELECT resource_type, parent_type, parent_id FROM main."${tables.link}" WHERE tenant_id = ? AND resource_id = 'f9'`,
						)
						.get(TENANT),
				).toEqual({ resource_type: "folder", parent_type: "workspace", parent_id: "w9" });
				expect(f.resourceRowOf("w9")).toEqual({ id: "w9" });
				expect(f.linkRow("w9")).toEqual({ parent_id: null });
				// With every type still enrolled the stored chain is valid: the SAME public read is not
				// corrupt and allocates no confirmation (rules out missing_row / invalid edge / heights).
				let at = f.mark();
				f.capture.reset();
				await readF9();
				expect(f.confirmations(at)).toEqual([]);
				expect(f.capture.saved()).toEqual([]);
				// Fixture-owned administrative corruption of the persisted admission ONLY: drop the
				// workspace ancestor from enrolled_types; folder stays enrolled; all else preserved.
				const admissionRow = () =>
					f.t.db
						.query(`SELECT * FROM main."${tables.admission}" WHERE tenant_id = ?`)
						.get(TENANT) as Record<string, unknown>;
				const before = admissionRow();
				const enrolled = JSON.parse(String(before.enrolled_types)) as string[];
				expect(enrolled).toContain("folder");
				expect(enrolled).toContain("workspace");
				f.constrained(
					`UPDATE main."${tables.admission}" SET enrolled_types = ? WHERE tenant_id = ?`,
					[JSON.stringify(enrolled.filter((type) => type !== "workspace")), TENANT],
				);
				const corrupted = admissionRow();
				const after = JSON.parse(String(corrupted.enrolled_types)) as string[];
				expect(after).toContain("folder");
				expect(after).not.toContain("workspace");
				expect({ ...corrupted, enrolled_types: null }).toEqual({ ...before, enrolled_types: null });
				expect(corrupted).toMatchObject({ state: "active" });
				// The ordinary public inherited read: original typed corrupt error, by reference
				// identity; read ROLLBACK, then exactly ONE fresh confirmation that re-proves the
				// unchanged (undeclared_type, workspace:w9) predicate and quarantines.
				at = f.mark();
				await f.original(readF9);
				f.expectSettledThenConfirmed(at, "COMMIT");
				expect(f.capture.outcomes()).toMatchObject([{ result: { status: "quarantined" } }]);
				expect(
					f.t.db
						.query(
							`SELECT state, resumes_state, quarantine_reason, quarantine_type, quarantine_id FROM main."${tables.admission}" WHERE tenant_id = ?`,
						)
						.get(TENANT),
				).toEqual({
					state: "quarantined",
					resumes_state: "active",
					quarantine_reason: "undeclared_type",
					quarantine_type: "workspace",
					quarantine_id: "w9",
				});
				await expectRefusal(readF9(), "quarantined");
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC2 adapter readAccessBatch with two corrupt candidates: one original error, ONE fresh confirmation after settlement, quarantine", async () => {
			const f = await prepare();
			try {
				// Both candidates structurally corrupt (a w9↔w8 parent cycle; no edge allows it).
				f.reparent("w9", "w8");
				f.reparent("w8", "w9");
				const bridge = getVersionedTransactionRuntime(f.t.primary.sharing);
				const pointer = await f.t.store.readActivePointer();
				const build = bridge.buildFromStoredState({
					tenantId: TENANT,
					pointer,
					version: await f.t.store.readVersion({ digest: pointer.digest ?? "" }),
					tenantRoles: await f.t.store.readTenantRoles({ tenantId: TENANT }),
					evaluatedAt: new Date().toISOString(),
				});
				const hierarchy = hierarchyReadRuntime(build.runtime.access);
				if (!hierarchy) throw new Error("hierarchy runtime");
				const at = f.mark();
				await f.original(() =>
					(
						f.t.primary.adapters.workspace as NonNullable<typeof f.t.primary.adapters.workspace>
					).readAccessBatch({
						tenantId: TENANT,
						resourceIds: ["w9", "w8"],
						requiredEligibleSubjects: [user("alice")],
						hierarchy,
					} as never),
				);
				f.expectSettledThenConfirmed(at, "COMMIT");
				expect(f.t.admission()).toMatchObject({ state: "quarantined" });
			} finally {
				await f.t.close();
			}
		}, 60_000);

		test("RC3 receipt defenses on an isolated shadow J: pairing, bounds and a wrong resultDigest are corrupt, never a replay", async () => {
			const f = await prepare();
			try {
				const SHADOW = "c1_test_shadow_rc3_receipt";
				f.t.db
					.run(`CREATE TABLE main."${SHADOW}" (tenant_id, idempotency_key, operation, actor_digest, request_digest,
  authority_epoch, lifecycle_generation, result_kind, result_digest, created_at)`);
				const shadowTables = Object.freeze({ ...tables, controlReceipt: SHADOW });
				const copy = (key: string, overrides: Record<string, unknown>) => {
					const base = f.t.db
						.query(
							`SELECT * FROM main."${tables.controlReceipt}" WHERE idempotency_key = 'activate-1'`,
						)
						.get() as Record<string, unknown>;
					const row: Record<string, unknown> = { ...base, idempotency_key: key, ...overrides };
					f.t.db.run(`INSERT INTO main."${SHADOW}" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
						row.tenant_id,
						row.idempotency_key,
						row.operation,
						row.actor_digest,
						row.request_digest,
						row.authority_epoch,
						row.lifecycle_generation,
						row.result_kind,
						row.result_digest,
						row.created_at,
					] as never);
				};
				const decode = (key: string) =>
					withImmediateRetry(f.t.executor, (tx) =>
						sqliteControlSession(tx, shadowTables).readControlReceipt(TENANT, key),
					);
				// Decoder: exact operation→result pairing and the 128-character bounds.
				for (const [name, overrides] of [
					["enroll→activated", { operation: "enroll", result_kind: "activated" }],
					["activate→enrolled", { result_kind: "enrolled" }],
					["release→activated", { operation: "release", result_kind: "activated" }],
					["epoch > 128", { authority_epoch: "e".repeat(129) }],
				] as const) {
					copy(name, overrides);
					expect({ name, decoded: await decode(name) }).toEqual({ name, decoded: "malformed" });
				}
				const longKey = "k".repeat(129);
				copy(longKey, {});
				expect(await decode(longKey)).toBe("malformed");
				// The real core replay over the shadow session (same captured backend; test composition):
				// an exact copy replays, a wrong resultDigest is corrupt before any effect.
				const authority = sqliteHierarchyControlAuthorityOf(f.t.control);
				if (!authority) throw new Error("authority");
				const capture = {
					configuration: authority.configuration,
					authorityEpoch: authority.authorityEpoch,
					configurationGeneration: authority.configurationGeneration,
					families: authority.families,
					policyStoreId: authority.policyStoreId,
				};
				/**
				 * The typed outcome ESCAPES the transaction callback (so the attempt rolls back, B included) and
				 * is unwrapped only OUTSIDE, after settlement.
				 */
				const replay = async (key: string) => {
					try {
						return await withImmediateRetry(f.t.executor, async (tx) => {
							const backend = authority.backendFor(tx);
							const control = {
								controlProfileId: backend.controlProfileId,
								issuer: backend.issuer,
								bootstrap: backend.bootstrap,
								readBootstrapRow: backend.readBootstrapRow,
								readPolicyIdentity: backend.readPolicyIdentity,
								buildRuntime: backend.buildRuntime,
								listRegisteredFamilies: backend.listRegisteredFamilies,
								readInstant: backend.readInstant,
								resolveIdentity: backend.resolveIdentity,
								fenceIdentities: backend.fenceIdentities,
								seal: backend.seal,
								session: sqliteControlSession(tx, shadowTables),
								unplacedResource: async () => undefined,
								uninitializedResource: async () => undefined,
								lockInitializedResource: async () => true,
								resourceExists: async () => true,
								readTenantBootstrap: async () => undefined,
								bindTenantCodec: async () => {},
							};
							return await controlActivate(control, capture, {
								tenantId: TENANT,
								actor: user("alice"),
								idempotencyKey: key,
							});
						});
					} catch (error) {
						if (error instanceof HierarchyControlOutcome) return error.result;
						throw error;
					}
				};
				/** B / admission / effects (H, links, inventory, progress) / J (real and shadow). */
				const state = () => ({
					barrier: f.t.barrier(),
					admission: f.t.admission(),
					hierarchyRevision: f.t.hRevision(),
					links: f.t.db
						.query(
							`SELECT * FROM main."${tables.link}" WHERE tenant_id = ? ORDER BY resource_type, resource_id`,
						)
						.all(TENANT),
					inventory: f.t.inventory(),
					progress: f.t.progress(),
					receipts: f.t.receipts(),
					shadow: f.t.db.query(`SELECT * FROM main."${SHADOW}" ORDER BY idempotency_key`).all(),
				});
				copy("exact", {});
				// The current lifecycle's genuine activation receipt replays exactly, and the replay attempt
				// rolled back: B, admission, effects and J are unchanged.
				const beforeExact = state();
				expect(await replay("exact")).toMatchObject({ status: "activated" });
				expect(state()).toEqual(beforeExact);
				copy("wrong-digest", { result_digest: `sha256:${"0".repeat(64)}` });
				const before = state();
				await expectRefusal(replay("wrong-digest"), "corrupt");
				expect(state()).toEqual(before);
				// The real J table keeps its SQL enforcement (immutable trigger + pairing CHECK).
				expect(() =>
					f.t.db.run(`UPDATE main."${tables.controlReceipt}" SET result_kind = 'enrolled'`),
				).toThrow("rolebook control receipts are immutable");
				expect(() =>
					f.t.db.run(
						`INSERT INTO main."${tables.controlReceipt}" (tenant_id, idempotency_key, operation, actor_digest, request_digest, authority_epoch, lifecycle_generation, result_kind, result_digest, created_at) SELECT tenant_id, 'pair', 'activate', actor_digest, request_digest, authority_epoch, lifecycle_generation, 'enrolled', result_digest, created_at FROM main."${tables.controlReceipt}" WHERE idempotency_key = 'enroll-1'`,
					),
				).toThrow();
			} finally {
				await f.t.close();
			}
		}, 60_000);
	},
);

for (const { change } of corpus.cases.filter(
	(c) => c.change === "rotate-epoch" || c.change === "swap-receipt-semantics",
))
	test(`receipt-bound control activation: ${change}`, async () => {
		const fx = await setup("bun");
		try {
			const tenant = TENANT;
			const table = tables;
			const query = (statement: string) => fx.executor.query(statement);
			const link = () =>
				query(
					`SELECT last_admitted_lifecycle_generation,last_admitted_receipt_digest FROM ${table.admission}`,
				);
			const activate = (key: string) => fx.as("alice").activate({ idempotencyKey: key });
			const reaching = definePolicy({
				...policy,
				roles: {
					...policy.roles,
					folder_viewer: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "document:read" }],
					},
				},
			} as never);
			await publish(fx.store, reaching);
			await fx.activateTenant();
			const grant = async () => {
				await query(
					`INSERT INTO ${table.link} (tenant_id, resource_type, resource_id, subtree_height, link_revision) VALUES ('${tenant}','folder','root',0,1)`,
				);
				await query(
					`INSERT INTO folder(workspace_id,id,version,visibility) VALUES ('${tenant}','root','v1' ,'private')`,
				);
				await query(
					`INSERT INTO folder_rolebook_member (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('${tenant}','root','user','bob','viewer',1,'user','alice')`,
				);
			};
			if (change === "rotate-epoch") {
				await grant();
				await fx.primary.sharing.refresh();
				const preview = await fx.primary.sharing.policies.previewImpact({
					candidate: policyDigest(reaching),
					tenantId: tenant,
					sample: { subjects: [user("alice")], resourceType: "folder", perSubjectLimit: 1 },
				});
				expect(preview).toMatchObject({ ok: true });
				expect(
					await fx.primary.sharing.policies.previewImpact({
						candidate: policyDigest(reaching),
						tenantId: tenant,
						pairs: [{ subject: user("alice"), resource: { type: "folder", id: "missing" } }],
					}),
				).toMatchObject({ ok: true });

				const next = await fx.deployment("rotated-epoch");
				const operations = sqliteHierarchyControlOperations(next.control);
				if (!operations) throw new Error("Missing control operations");
				expect(await operations.rotateAuthorityEpoch(tenant)).toMatchObject({ status: "rotated" });
				const cleared = await link();
				expect(cleared.rows).toEqual([
					{ last_admitted_receipt_digest: null, last_admitted_lifecycle_generation: null },
				]);
				const authority = sqliteHierarchyControlAuthorityOf(next.control);
				if (!authority) throw new Error("Missing hierarchy authority");
				const pointer = await fx.store.readActivePointer();
				const build = getVersionedTransactionRuntime(fx.primary.sharing).buildFromStoredState({
					tenantId: tenant,
					pointer,
					version: await fx.store.readVersion({ digest: pointer.digest ?? "" }),
					tenantRoles: await fx.store.readTenantRoles({ tenantId: tenant }),
					evaluatedAt: new Date().toISOString(),
				});
				const hierarchy = hierarchyReadRuntime(build.runtime.access);
				if (!hierarchy) throw new Error("Missing hierarchy runtime");
				const store = createSqliteHierarchyStore({
					executor: fx.executor,
					bootstrap: fx.bootstrapProvider,
					policyStore: { tablePrefix: "rolebook" },
				});
				const input = {
					tenantId: tenant,
					authorityEpoch: authority.authorityEpoch,
					policy: build.runtime.access.policy,
					graph: hierarchy.graph,
					inheritingTypes: authority.configuration.types,
					configurations: hierarchy.configurations,
					relations: authority.families,
					configurationGeneration: authority.configurationGeneration,
					expectedPolicy: build.expectedPolicy,
					customRoleViews: build.customRoleViews ?? [],
				};
				expect(await store.inventoryBatch(input)).toMatchObject({
					status: "blocked",
					role: "viewer",
				});
				expect(await store.activate(input)).toMatchObject({ status: "inventory_incomplete" });
				expect(await operations.runInventoryBatch(tenant)).toMatchObject({
					status: "inventory_incomplete",
				});
				expect(await fx.as("alice", next.control).activate({ idempotencyKey: "rotated" })).toEqual({
					status: "inventory_incomplete",
				});
				expect(await link()).toEqual(cleared);
				return;
			}
			const first = await link();
			await publish(fx.store, policy2);
			expect(await activate("begin")).toMatchObject({ status: "inventory_incomplete" });
			expect(await fx.operations.runInventoryBatch(tenant)).toMatchObject({ status: "complete" });
			const changed = await fx.deployment(EPOCH, {}, undefined, false, true);
			expect(await fx.as("alice", changed.control).activate({ idempotencyKey: "drift" })).toEqual({
				status: "inventory_incomplete",
			});
			expect(await link()).toEqual(first);
			expect(await activate("second")).toMatchObject({ status: "activated" });
			const second = await link();
			expect(second).not.toEqual(first);
			await publish(fx.store, reaching);
			expect(await activate("restore")).toMatchObject({ status: "inventory_incomplete" });
			await query(
				`UPDATE ${table.authoritySemantics} SET (semantics_json,semantics_digest)=(SELECT semantics_json,semantics_digest FROM ${table.authoritySemantics} ORDER BY lifecycle_generation LIMIT 1) WHERE lifecycle_generation=(SELECT MAX(lifecycle_generation) FROM ${table.authoritySemantics})`,
			);
			await grant();
			expect(await fx.operations.runInventoryBatch(tenant)).toMatchObject({
				status: "inventory_incomplete",
			});
			expect(await activate("tampered")).toEqual({ status: "inventory_incomplete" });
			expect(await link()).toEqual(second);
		} finally {
			await fx.close();
		}
	}, 60000);

test("corrupt admission links and unreadable authenticated preimages fail closed", async () => {
	const fx = await setup("bun");
	try {
		await fx.activateTenant();
		const table = tables;
		const query = (statement: string) => fx.executor.query(statement);
		const readLink = () =>
			query(
				`SELECT last_admitted_receipt_digest,last_admitted_lifecycle_generation FROM ${table.admission}`,
			);
		const before = await readLink();
		expect(
			await query(
				`UPDATE ${table.admissionBootstrap} SET bootstrap_descriptor_digest='sha256:${"f".repeat(64)}'`,
			).then(
				() => null,
				(e) => String(e),
			),
		).toContain("immutable");
		expect(await readLink()).toEqual(before);
		const scan = () => fx.as("alice").previewPublishReadmission({ candidatePolicy: policy });
		for (const text of ["{", "null", "[]", "false"]) {
			const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
			await query(
				`UPDATE ${table.authoritySemantics} SET receipt_preimage_json='${text}',receipt_digest='${digest}'`,
			);
			await query(
				`UPDATE ${table.admission} SET receipt_digest='${digest}',last_admitted_receipt_digest='${digest}'`,
			);
			expect(await scan()).toMatchObject({ status: "baseline_missing", blocking: [] });
		}
		const good = `'sha256:${"f".repeat(64)}'`;
		const malformed = [
			"last_admitted_lifecycle_generation=0",
			"last_admitted_lifecycle_generation=-1",
			"last_admitted_receipt_digest='invalid'",
			"last_admitted_receipt_digest=NULL",
			"last_admitted_lifecycle_generation=NULL",
		];
		for (const set of [...malformed, `last_admitted_receipt_digest=${good}||char(0)`])
			expect(
				await query(`UPDATE ${table.admission} SET ${set}`).then(
					() => null,
					(e) => String(e),
				),
			).toMatch(/constraint/i);
		await query("PRAGMA ignore_check_constraints=ON");
		for (const set of malformed) {
			await query(
				`UPDATE ${table.admission} SET last_admitted_receipt_digest=${good},last_admitted_lifecycle_generation=lifecycle_generation`,
			);
			await query(`UPDATE ${table.admission} SET ${set}`);
			expect(await scan().catch((e: unknown) => e)).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "corrupt",
			});
		}
		// A legacy header may predate the separate bootstrap binding row.
		await query(`DROP TRIGGER "${table.admissionBootstrap}_refuse_delete"`);
		await query(`DELETE FROM ${table.admissionBootstrap}`);
		await query(
			`UPDATE ${table.admission} SET last_admitted_receipt_digest=receipt_digest,last_admitted_lifecycle_generation=lifecycle_generation`,
		);
		await query("PRAGMA ignore_check_constraints=OFF");
		await query(
			`INSERT INTO ${table.admissionBootstrap}(tenant_id,bootstrap_descriptor_digest) VALUES ('${TENANT}',${good})`,
		);
		expect((await readLink()).rows).toEqual([
			{ last_admitted_receipt_digest: null, last_admitted_lifecycle_generation: null },
		]);
	} finally {
		await fx.close();
	}
});
