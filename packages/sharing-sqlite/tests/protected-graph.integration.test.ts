/**
 * Protected #189 admission once a group graph exists. Graph-only tenants are not flat, and a
 * combined hierarchy keeps Gg ahead of the journal and the target. The public worker executor
 * is the only SQLite connection.
 */
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canonicalPolicyJson,
	definePolicy,
	type ResourceRef,
	trustedResource,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
	policyDigest,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	defineGroupGraphCommands,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteGroupGraphFacade } from "../src/group-graph-commands.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createSqliteHierarchyControl,
	sqliteHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyPolicyCatalogRegistration,
	applyProtectedWriteMigrations,
	createHierarchyControlMigrations,
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteGroupGraphControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteProtectedWriteReceipts,
	createSqliteSharingAdapter,
	quoteIdentifier,
	sharingTables,
	type ParameterizedSqliteExecutor,
	type ProtectedUpdateGuard,
	ProtectedWriteDeniedError,
} from "../src/index.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { hierarchyFamily } from "./support.js";

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const tenant = "t-protected";
const ada: ResourceRef = { type: "user", id: "ada" };
const bea: ResourceRef = { type: "user", id: "bea" };
const ned: ResourceRef = { type: "user", id: "ned" };
const outsider: ResourceRef = { type: "user", id: "outsider" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;
const hierarchyActions = [
	"root_create",
	"root_place",
	"enroll",
	"activate",
	"release",
	"repair",
] as const;

function deferred() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function workerRefusal(operation: Promise<unknown>): Promise<unknown> {
	try {
		await operation;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the worker operation to be refused");
}

async function publish(
	store: ReturnType<typeof createSqlitePolicyStore>,
	version: ReturnType<typeof definePolicy>,
) {
	const digest = policyDigest(version);
	const at = new Date();
	const publisher = { type: "user", id: "op" };
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(version),
			createdAt: at,
			createdBy: publisher,
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor: publisher,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: publisher,
		audit: {
			id: crypto.randomUUID(),
			action: "policy.activated",
			digest,
			actor: publisher,
			occurredAt: at,
		},
	});
}

function assignment(subject: ResourceRef, role: string, resource: ResourceRef) {
	return {
		subject,
		role,
		scope: { resource, appliesTo: "self" as const },
	};
}

const project = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
} as const;

test("graph-only protected writes admit Gg before lookup and keep unqualified entries unavailable", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-protected-graph-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const names = sharingTables(project);
	const policy = definePolicy({
		resources: {
			tenant_admin: { actions: [...graphActions] },
			project: { actions: ["read", "update", "delete", "move", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: graphActions.map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:update" },
					{ effect: "allow" as const, permission: "project:manage" },
				],
			},
			project_editor: {
				scope: "project",
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:update" },
				],
			},
			project_blocked: {
				scope: "project",
				rules: [{ effect: "deny" as const, permission: "project:update" }],
			},
		},
	});
	const adminDb = new Database(path);
	adminDb.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
	adminDb.exec(`CREATE TABLE project (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	for (const id of ["project-a", "project-b", "project-c", "project-d", "project-new"])
		adminDb.run(
			`INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
			[tenant, id],
		);
	for (const migration of createResourceSharingMigrations(project)) adminDb.exec(migration.sql);
	for (const migration of createHierarchyControlMigrations()) adminDb.exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) adminDb.exec(migration.sql);
	adminDb.exec(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	adminDb.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	adminDb.exec(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (tenant_id, id))`);
	adminDb.exec(`CREATE TABLE team_member (
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
	for (const id of ["child", "parent", "leaf", "blocker"])
		adminDb.run(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`, [tenant, id]);
	adminDb.exec(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	const insertIdentity = (id: string, assignments: readonly unknown[]) => {
		adminDb.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, 1, 1, ?, '[]', '{}', NULL)`,
			[tenant, id, JSON.stringify(assignments)],
		);
	};
	insertIdentity("ada", [assignment(ada, "control", { type: "tenant_admin", id: "admin" })]);
	insertIdentity("bea", []);
	insertIdentity("ned", [
		{
			subject: { type: "team", id: "blocker" },
			role: "project_blocked",
			scope: { resource: { type: "project", id: "project-a" }, appliesTo: "self" },
		},
	]);
	insertIdentity("outsider", []);
	adminDb.run(
		`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'child', 'bea'), (?, 'leaf', 'ned')`,
		[tenant, tenant],
	);
	adminDb.close();

	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 3 });
	try {
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: ["rolebook_control"],
		});
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		const store = createSqlitePolicyStore({ executor });
		expect(await publish(store, policy)).toMatchObject({ status: "activated" });
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const bootstrapDescriptor = {
			resourceType: "tenant_admin",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		} as const;
		const bootstrap = createSqliteBootstrapIntegrity({
			policyStore: { tablePrefix: "rolebook" },
			descriptor: bootstrapDescriptor,
		});
		const directoryReader = {
			async readDirectTeams(input: {
				readonly executor: ParameterizedSqliteExecutor;
				readonly tenantId: string;
				readonly subject: ResourceRef;
			}) {
				const result = await input.executor.query<{ team_id: string }>(
					`SELECT team_id FROM team_member WHERE tenant_id = ? AND user_id = ? ORDER BY team_id`,
					[input.tenantId, input.subject.id],
				);
				return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
			},
			async readEndpoint(input: {
				readonly executor: ParameterizedSqliteExecutor;
				readonly tenantId: string;
				readonly group: ResourceRef;
			}) {
				const result = await input.executor.query<{ incarnation: string }>(
					`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
					[input.tenantId, input.group.id],
				);
				const row = result.rows[0];
				return row
					? { present: true as const, incarnation: row.incarnation }
					: { present: false as const };
			},
		};
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				integrity: bootstrap,
				directory: directoryReader,
			},
		});
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter,
						ownershipRole: "project_owner",
						memberRoles: { editor: "project_editor" },
						actions: {
							read: "project:read",
							update: "project:update",
							delete: "project:delete",
							move: "project:move",
						},
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const control = createSqliteGroupGraphControl({
			executor,
			teamType: "team",
			identityStability: "registry_incarnation",
			actor: ada,
			policy,
			bootstrapType: "tenant_admin",
			actions: {
				activate: "tenant_admin:graph_activate",
				link: "tenant_admin:graph_link",
				unlink: "tenant_admin:graph_unlink",
				repairUnlink: "tenant_admin:graph_repair_unlink",
				heightRepair: "tenant_admin:graph_height_repair",
				release: "tenant_admin:graph_release",
			},
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
			policyStore: store,
			sharing,
			identity: projection,
			bootstrap: {
				policyStore: { tablePrefix: "rolebook" },
				descriptor: bootstrapDescriptor,
			},
			registry: (tx) => ({
				async readEndpoint(group: ResourceRef) {
					return directoryReader.readEndpoint({ executor: tx, tenantId: tenant, group });
				},
			}),
		});
		expect(
			await adapter.initializeResource({
				tenantId: tenant,
				resourceId: "project-a",
				owner: ada,
				actor: ada,
				occurredAt: new Date(),
			}),
		).toBe("applied");
		for (const id of ["project-b", "project-c", "project-d"])
			expect(
				await adapter.initializeResource({
					tenantId: tenant,
					resourceId: id,
					owner: ada,
					actor: ada,
					occurredAt: new Date(),
				}),
			).toBe("applied");
		const member = quoteIdentifier(["main", names.member]);
		const now = Date.now();
		await executor.query(
			`INSERT INTO ${member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'project-a', 'user', 'bea', 'editor', ?, 'user', 'ada')`,
			[tenant, now],
		);
		const incarnation = String(
			(
				await executor.query<{ incarnation_id: string }>(
					`SELECT incarnation_id FROM ${quoteIdentifier(["main", names.owner])} WHERE tenant_id = ? AND resource_id = 'project-a'`,
					[tenant],
				)
			).rows[0]?.incarnation_id,
		);
		const authority = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "protected-graph",
			authorityEpoch: "epoch",
			journalPrefix: "protected",
			managed: {
				target: {
					schema: "main",
					table: "project",
					userColumns: ["workspace_id", "id", "version", "visibility", "rolebook_sharing_revision"],
				},
				fields: [{ field: "visibility", column: "visibility", codec: "text" as const }],
			},
		});
		const scope = authority.forScope({ tenantId: tenant, actor: bea });
		const absent = {
			resource: { type: "project", id: "project-a" },
			action: "update",
			incarnationId: incarnation,
			idempotencyKey: "absent-direct",
			payload: { visibility: "open" },
			postVersion: "v2",
		};
		// The flat adapter has no groupGraph option and must keep the policy store's executor.
		// The pause is after the eligibility read, which is inside the deferred snapshot, and
		// before the lock-free Gg lookup. The protected write already holds BEGIN IMMEDIATE.
		// activate() is the production facade and cannot commit until that write releases.
		// This is the only activation in this test.
		let pauseFlatRead:
			| { readonly held: ReturnType<typeof deferred>; readonly release: Promise<void> }
			| undefined;
		const flat = createSqliteSharingAdapter({
			executor,
			resource: project,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: async (input) => {
				const current = await projection.lockEligibleSubjects(input);
				const gate = pauseFlatRead;
				if (gate) {
					pauseFlatRead = undefined;
					gate.held.resolve();
					await gate.release;
				}
				return current;
			},
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const flatSharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: flat,
						ownershipRole: "project_owner",
						memberRoles: { editor: "project_editor" },
						actions: {
							read: "project:read",
							update: "project:update",
							delete: "project:delete",
							move: "project:move",
						},
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal({
					tenantId,
					subject,
				}: {
					readonly tenantId: string;
					readonly subject: ResourceRef;
				}) {
					if (tenantId !== tenant || subject.type !== "user" || subject.id !== bea.id)
						throw new Error("External identity forbidden");
					return {
						eligible: true as const,
						subject,
						tenantScope: { type: "tenant" as const, id: tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const flatAuthority = createSqliteProtectedWriteAdapter({
			adapter: flat,
			sharing: flatSharing,
			identity: projection.identity,
			environmentId: "protected-graph",
			authorityEpoch: "epoch",
			journalPrefix: "protected",
		});
		const graphTable = quoteIdentifier(["main", control.tables.groupGraph]);
		const readHeld = deferred();
		const readRelease = deferred();
		pauseFlatRead = { held: readHeld, release: readRelease.promise };
		let readSettled = false;
		const reading = flatSharing
			.forTenant({ tenantId: tenant, actor: bea })
			.authorize({ resource: { type: "project", id: "project-a" }, action: "read" })
			.then(
				(result) => {
					readSettled = true;
					return { ok: true as const, result };
				},
				(error: unknown) => {
					readSettled = true;
					return { ok: false as const, error };
				},
			);
		const held = deferred();
		const started = deferred();
		let racing: Promise<{ ok: true; result: unknown } | { ok: false; error: unknown }> | undefined;
		let activating:
			| Promise<{ ok: true; result: unknown } | { ok: false; error: unknown }>
			| undefined;
		try {
			const waitFor = async (signal: Promise<void>, label: string) => {
				const deadline = Date.now() + 8_000;
				for (;;) {
					const ready = await Promise.race([
						signal.then(() => true as const),
						Bun.sleep(20).then(() => false as const),
					]);
					if (ready) return;
					if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
				}
			};
			// The policy read takes its own immediate transaction. Reach the deferred
			// snapshot before the protected writer takes the database lock.
			const readDeadline = Date.now() + 8_000;
			for (;;) {
				if (readSettled) {
					const outcome = await reading;
					if (!outcome.ok) throw outcome.error;
					throw new Error("graph-absent flat read finished before its snapshot pause");
				}
				const ready = await Promise.race([
					readHeld.promise.then(() => true as const),
					Bun.sleep(20).then(() => false as const),
				]);
				if (ready) break;
				if (Date.now() >= readDeadline)
					throw new Error("timed out waiting for graph-absent flat read");
			}
			racing = scope
				.withAuthorizedTransaction(absent, async (guard: ProtectedUpdateGuard) => {
					const present = await guard.executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM ${graphTable} WHERE tenant_id = ?`,
						[tenant],
					);
					expect(Number(present.rows[0]?.n ?? 0)).toBe(0);
					started.resolve();
					await held.promise;
					await guard.executor.query(
						`UPDATE project SET version = 'v2' WHERE workspace_id = ? AND id = ?`,
						[tenant, guard.resource.ref.id],
					);
					return { version: "v2" };
				})
				.then(
					(result) => ({ ok: true as const, result }),
					(error: unknown) => ({ ok: false as const, error }),
				);
			await waitFor(started.promise, "graph-absent protected write");
			let activationFinished = false;
			activating = control.facade.activate(tenant).then(
				(result) => {
					activationFinished = true;
					return { ok: true as const, result };
				},
				(error: unknown) => {
					activationFinished = true;
					return { ok: false as const, error };
				},
			);
			const side = new Database(path);
			side.exec("PRAGMA busy_timeout = 0");
			let writerLockHeld = false;
			let absentGraph = false;
			try {
				const count = side
					.query(`SELECT count(*) AS n FROM ${graphTable} WHERE tenant_id = ?`)
					.get(tenant) as { n: number } | null;
				absentGraph = Number(count?.n ?? 0) === 0;
				try {
					side.exec("BEGIN IMMEDIATE");
				} catch (error) {
					writerLockHeld = error instanceof Error && /busy|locked/i.test(error.message);
				}
			} finally {
				try {
					side.exec("ROLLBACK");
				} catch {
					// The probe never became the writer.
				}
				side.close();
			}
			expect(activationFinished).toBe(false);
			expect(writerLockHeld).toBe(true);
			expect(absentGraph).toBe(true);
			held.resolve();
			const written = await racing;
			const activated = await activating;
			if (!written.ok) throw written.error;
			if (!activated.ok) throw activated.error;
			expect(written.result).toMatchObject({ status: "committed" });
			expect(activated.result).toMatchObject({ status: "applied", effect: "activated" });
			const admitted = new Database(path);
			try {
				const row = admitted
					.query(
						`SELECT state, bootstrap_descriptor AS descriptor FROM ${graphTable} WHERE tenant_id = ?`,
					)
					.get(tenant) as { state: string; descriptor: string } | null;
				expect(row).toEqual({
					state: "active",
					descriptor: control.integrity.descriptorDigest,
				});
			} finally {
				admitted.close();
			}
			expect(
				(
					await executor.query<{ version: string }>(
						`SELECT version FROM project WHERE workspace_id = ? AND id = 'project-a'`,
						[tenant],
					)
				).rows[0]?.version,
			).toBe("v2");
			readRelease.resolve();
			const decision = await reading;
			if (!decision.ok) throw decision.error;
			expect(decision.result).toMatchObject({ allowed: true });
			const later = await workerRefusal(
				flatSharing
					.forTenant({ tenantId: tenant, actor: bea })
					.authorize({ resource: { type: "project", id: "project-a" }, action: "read" }),
			);
			expect(later).toBeInstanceOf(HierarchyUnavailableError);
			expect(later).toMatchObject({ reason: "profile_mismatch" });
		} finally {
			held.resolve();
			readRelease.resolve();
			pauseFlatRead = undefined;
			await Promise.allSettled([
				reading,
				...(racing ? [racing] : []),
				...(activating ? [activating] : []),
			]);
		}
		expect(
			await control.facade.link(
				tenant,
				{ type: "team", id: "child" },
				{ type: "team", id: "parent" },
			),
		).toMatchObject({
			effect: "change",
		});
		expect(
			await control.facade.link(
				tenant,
				{ type: "team", id: "leaf" },
				{ type: "team", id: "blocker" },
			),
		).toMatchObject({
			effect: "change",
		});
		await executor.query(`DELETE FROM ${member} WHERE tenant_id = ? AND subject_id = 'bea'`, [
			tenant,
		]);
		for (const id of ["project-a", "project-b", "project-c", "project-d"])
			await executor.query(
				`INSERT INTO ${member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, ?, 'team', 'parent', 'editor', ?, 'user', 'ada')`,
				[tenant, id, now],
			);
		await executor.query(
			`INSERT INTO ${member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'project-a', 'user', 'ned', 'editor', ?, 'user', 'ada')`,
			[tenant, now],
		);
		const nested = {
			...absent,
			idempotencyKey: "ancestor-allow",
			postVersion: "v3",
		};
		const allowed = await scope.withAuthorizedTransaction(nested, async (guard) => {
			await guard.executor.query(
				`UPDATE project SET version = 'v3' WHERE workspace_id = ? AND id = ?`,
				[tenant, guard.resource.ref.id],
			);
			return { version: "v3" };
		});
		expect(allowed.status).toBe("committed");
		expect(await scope.withAuthorizedTransaction(nested, async () => ({ version: "v3" }))).toEqual({
			status: "replayed",
			receipt: allowed.receipt,
		});
		const receipts = createSqliteProtectedWriteReceipts({ receiptRoute: authority.receiptRoute() });
		expect(
			await receipts.forScope({ tenantId: tenant, actor: bea }).lookup({
				idempotencyKey: "ancestor-allow",
			}),
		).toBeDefined();
		const historical = await scope.lookupReceipt(absent);
		expect(historical?.receiptId).toBeDefined();
		expect(
			(
				await executor.query<{ version: string }>(
					`SELECT version FROM project WHERE id = 'project-a'`,
				)
			).rows[0]?.version,
		).toBe("v3");
		const auditsBefore = Number(
			(
				await executor.query<{ n: number }>(
					`SELECT count(*) AS n FROM ${quoteIdentifier(["main", names.audit])}`,
				)
			).rows[0]?.n ?? 0,
		);
		const deniedKey = "ancestor-deny";
		const denied = await workerRefusal(
			authority
				.forScope({ tenantId: tenant, actor: ned })
				.withAuthorizedTransaction(
					{ ...absent, idempotencyKey: deniedKey, postVersion: "v4" },
					async () => ({ version: "v4" }),
				),
		);
		expect(denied).toBeInstanceOf(ProtectedWriteDeniedError);
		expect(
			Number(
				(
					await executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM protected_receipt_v1 WHERE idempotency_key = ?`,
						[deniedKey],
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(0);
		expect(
			(
				await executor.query<{ version: string }>(
					`SELECT version FROM project WHERE id = 'project-a'`,
				)
			).rows[0]?.version,
		).toBe("v3");
		const outsiderError = await workerRefusal(
			authority
				.forScope({ tenantId: tenant, actor: outsider })
				.withAuthorizedTransaction(
					{ ...absent, idempotencyKey: "outsider", postVersion: "v4" },
					async () => ({ version: "v4" }),
				),
		);
		expect(outsiderError).toBeInstanceOf(ProtectedWriteDeniedError);
		const managedIncarnation = String(
			(
				await executor.query<{ incarnation_id: string }>(
					`SELECT incarnation_id FROM ${quoteIdentifier(["main", names.owner])} WHERE resource_id = 'project-b'`,
				)
			).rows[0]?.incarnation_id,
		);
		const managedInput = {
			resource: { type: "project", id: "project-b" },
			action: "update",
			incarnationId: managedIncarnation,
			idempotencyKey: "managed-ancestor",
			postVersion: "v2",
			expectedVersion: "v1",
			patch: { visibility: "team" },
		};
		expect((await scope.withManagedUpdate(managedInput)).status).toBe("committed");
		expect(
			(
				await executor.query<{ visibility: string; version: string }>(
					`SELECT visibility, version FROM project WHERE id = 'project-b'`,
				)
			).rows[0],
		).toEqual({ visibility: "team", version: "v2" });
		const batchIncarnation = async (id: string) =>
			String(
				(
					await executor.query<{ incarnation_id: string }>(
						`SELECT incarnation_id FROM ${quoteIdentifier(["main", names.owner])} WHERE resource_id = ?`,
						[id],
					)
				).rows[0]?.incarnation_id,
			);
		const batch = await scope.withManagedUpdates({
			idempotencyKey: "batch-ancestor",
			updates: [
				{
					resource: { type: "project", id: "project-c" },
					action: "update",
					incarnationId: await batchIncarnation("project-c"),
					expectedVersion: "v1",
					postVersion: "v2",
					patch: { visibility: "c" },
				},
				{
					resource: { type: "project", id: "project-d" },
					action: "update",
					incarnationId: await batchIncarnation("project-d"),
					expectedVersion: "v1",
					postVersion: "v2",
					patch: { visibility: "d" },
				},
			],
		});
		expect(batch.status).toBe("committed");
		expect(
			await scope.lookupManagedUpdatesReceipt({
				idempotencyKey: "batch-ancestor",
				updates: [
					{
						resource: { type: "project", id: "project-c" },
						action: "update",
						incarnationId: await batchIncarnation("project-c"),
						expectedVersion: "v1",
						postVersion: "v2",
						patch: { visibility: "c" },
					},
					{
						resource: { type: "project", id: "project-d" },
						action: "update",
						incarnationId: await batchIncarnation("project-d"),
						expectedVersion: "v1",
						postVersion: "v2",
						patch: { visibility: "d" },
					},
				],
			}),
		).toEqual(batch.receipt);
		const deleteRefused = await workerRefusal(
			scope.withManagedDelete({
				resource: { type: "project", id: "project-a" },
				action: "delete",
				incarnationId: incarnation,
				idempotencyKey: "graph-delete",
				expectedVersion: "v3",
			}),
		);
		expect(deleteRefused).toMatchObject({ reason: "lineage_invalid" });
		let deleteCalled = false;
		const lifecycleDelete = await workerRefusal(
			adapter.withLifecycleTransaction((tx) =>
				adapter.resourceDeletedInTransaction(tx, {
					tenantId: tenant,
					resourceId: "project-a",
					actor: ada,
					requiredEligibleSubjects: [],
					idempotencyKey: "life-delete",
					idempotencyFingerprint: "life-delete",
					occurredAt: new Date(),
					expectedResourceVersion: "v3",
					expectedSharingRevision: "0",
					deleteResource: async () => {
						deleteCalled = true;
						return "applied";
					},
				}),
			),
		);
		expect(lifecycleDelete).toMatchObject({ reason: "lineage_invalid" });
		expect(deleteCalled).toBe(false);
		let moveCalled = false;
		const lifecycleMove = await workerRefusal(
			adapter.withLifecycleTransaction((tx) =>
				adapter.resourceMovedInTransaction(tx, {
					fromTenantId: tenant,
					toTenantId: tenant,
					resourceId: "project-a",
					actor: ada,
					requiredEligibleSubjects: [],
					idempotencyKey: "life-move",
					idempotencyFingerprint: "life-move",
					occurredAt: new Date(),
					expectedResourceVersion: "v3",
					resultingResourceVersion: "v4",
					expectedSharingRevision: "0",
					moveResource: async () => {
						moveCalled = true;
						return "applied";
					},
				}),
			),
		);
		expect(lifecycleMove).toMatchObject({ reason: "lineage_invalid" });
		expect(moveCalled).toBe(false);
		const lifecycleInit = await workerRefusal(
			adapter.initializeResource({
				tenantId: tenant,
				resourceId: "project-new",
				owner: ada,
				actor: ada,
				occurredAt: new Date(),
			}),
		);
		expect(lifecycleInit).toMatchObject({ reason: "lineage_invalid" });
		expect(
			(
				await executor.query<{ n: number }>(
					`SELECT count(*) AS n FROM ${quoteIdentifier(["main", names.owner])} WHERE resource_id = 'project-new'`,
				)
			).rows[0]?.n,
		).toBe(0);
		expect(
			Number(
				(
					await executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM ${quoteIdentifier(["main", names.audit])}`,
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(auditsBefore);
		await executor.query(`ALTER TABLE protected_receipt_v1 RENAME TO protected_receipt_hidden`);
		const flatLookup = await workerRefusal(
			flatAuthority.forScope({ tenantId: tenant, actor: bea }).lookupReceipt(absent),
		);
		expect(flatLookup).toBeInstanceOf(HierarchyUnavailableError);
		expect(flatLookup).toMatchObject({ reason: "profile_mismatch" });
		await executor.query(`ALTER TABLE protected_receipt_hidden RENAME TO protected_receipt_v1`);
		expect(await scope.lookupReceipt(nested)).toEqual(allowed.receipt);
		await executor.query(
			`UPDATE ${quoteIdentifier(["main", control.tables.groupGraph])} SET state = 'quarantined' WHERE tenant_id = ?`,
			[tenant],
		);
		const quarantined = await workerRefusal(scope.lookupReceipt(nested));
		expect(quarantined).toMatchObject({ reason: "graph_quarantined" });
		expect(
			(
				await executor.query<{ version: string }>(
					`SELECT version FROM project WHERE id = 'project-a'`,
				)
			).rows[0]?.version,
		).toBe("v3");
	} finally {
		await executor.close();
	}
}, 60_000);

test("combined hierarchy and graph protected writes take Gg before effects and still refuse a flat adapter", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-protected-combined-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const family = hierarchyFamily("folder");
	const names = sharingTables(family.descriptor);
	const tables = hierarchyControlTables();
	const combined = definePolicy({
		resources: {
			tenant_admin: { actions: [...graphActions, ...hierarchyActions] },
			folder: { actions: ["read", "update", "delete", "move", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: [...graphActions, ...hierarchyActions].map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			folder_owner: {
				scope: "folder",
				rules: [
					{ effect: "allow" as const, permission: "folder:read" },
					{ effect: "allow" as const, permission: "folder:update" },
					{ effect: "allow" as const, permission: "folder:manage" },
				],
			},
			folder_editor: {
				scope: "folder",
				rules: [
					{ effect: "allow" as const, permission: "folder:read" },
					{ effect: "allow" as const, permission: "folder:update" },
				],
			},
			folder_blocked: {
				scope: "folder",
				rules: [{ effect: "deny" as const, permission: "folder:update" }],
			},
		},
	});
	const hierarchyCommands = {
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
		types: { folder: { delete: "folder:delete", move: "folder:move" } },
	} as const;
	const graphCommands = defineGroupGraphCommands(combined, {
		bootstrapType: "tenant_admin",
		actions: {
			activate: "tenant_admin:graph_activate",
			link: "tenant_admin:graph_link",
			unlink: "tenant_admin:graph_unlink",
			repairUnlink: "tenant_admin:graph_repair_unlink",
			heightRepair: "tenant_admin:graph_height_repair",
			release: "tenant_admin:graph_release",
		},
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
	});
	const adminDb = new Database(path);
	adminDb.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
	adminDb.run(family.schema);
	for (const migration of createResourceSharingMigrations(family.descriptor))
		adminDb.run(migration.sql);
	for (const migration of createPolicyStoreMigrations()) adminDb.run(migration.sql);
	adminDb.run(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	adminDb.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	adminDb.run(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (tenant_id, id))`);
	adminDb.run(`CREATE TABLE team_member (
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
	for (const id of ["child", "parent", "leaf", "blocker"])
		adminDb.run(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`, [tenant, id]);
	adminDb.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	adminDb.run(
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'ada', 1, 1, ?, '[]', '{}', NULL),
       (?, 'user', 'bea', 1, 1, '[]', '[]', '{}', NULL),
       (?, 'user', 'ned', 1, 1, ?, '[]', '{}', NULL)`,
		[
			tenant,
			JSON.stringify([assignment(ada, "control", { type: "tenant_admin", id: "admin" })]),
			tenant,
			tenant,
			JSON.stringify([
				{
					subject: { type: "team", id: "blocker" },
					role: "folder_blocked",
					scope: { resource: { type: "folder", id: "folder-1" }, appliesTo: "self" },
				},
			]),
		],
	);
	adminDb.run(
		`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'child', 'bea'), (?, 'leaf', 'ned')`,
		[tenant, tenant],
	);
	adminDb.close();
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: [tables.prefix],
		});
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		const bootstrap = createSqliteBootstrapIntegrity({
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
		const store = createSqlitePolicyStore({ executor });
		expect(await publish(store, combined)).toMatchObject({ status: "activated" });
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const directoryReader = {
			async readDirectTeams(input: {
				readonly executor: ParameterizedSqliteExecutor;
				readonly tenantId: string;
				readonly subject: ResourceRef;
			}) {
				const result = await input.executor.query<{ team_id: string }>(
					`SELECT team_id FROM team_member WHERE tenant_id = ? AND user_id = ? ORDER BY team_id`,
					[input.tenantId, input.subject.id],
				);
				return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
			},
			async readEndpoint(input: {
				readonly executor: ParameterizedSqliteExecutor;
				readonly tenantId: string;
				readonly group: ResourceRef;
			}) {
				const result = await input.executor.query<{ incarnation: string }>(
					`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
					[input.tenantId, input.group.id],
				);
				const row = result.rows[0];
				return row
					? { present: true as const, incarnation: row.incarnation }
					: { present: false as const };
			},
		};
		const bound = bindHierarchyCommandConfiguration(
			combined,
			{ folder: { management: { members: "folder:manage" } } },
			hierarchyCommands,
		);
		const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: family.descriptor,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				integrity: bootstrap,
				directory: directoryReader,
			},
		});
		configureSqliteAdapterHierarchyReads(adapter, {
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
			identity: projection.identity,
			fences: projection,
			bootstrap,
		});
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: combined,
				resources: {
					folder: {
						adapter,
						ownershipRole: "folder_owner",
						memberRoles: { editor: "folder_editor" },
						actions: {
							read: "folder:read",
							update: "folder:update",
							delete: "folder:delete",
							move: "folder:move",
						},
						management: {
							members: "folder:manage",
							invitations: "folder:manage",
							ownership: "folder:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const control = createSqliteHierarchyControl({
			sharing,
			policy: combined,
			commands: hierarchyCommands,
			bootstrap,
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
		});
		const actorControl = control.forTenant({ tenantId: tenant, actor: ada });
		const operations = sqliteHierarchyControlOperations(control);
		if (!operations) throw new Error("missing hierarchy operations");
		expect(await actorControl.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
			status: "enrolled",
		});
		expect(await operations.runInventoryBatch(tenant)).toEqual({ status: "complete" });
		expect(await actorControl.activate({ idempotencyKey: "activate-1" })).toMatchObject({
			status: "activated",
		});
		expect(
			await actorControl.structure.create({
				resource: { type: "folder", id: "folder-1" },
				parent: null,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				createResource: async (tx) => {
					await tx.query(
						`INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'folder-1', 'v1', 'private')`,
						[tenant],
					);
					return "applied";
				},
			}),
		).toMatchObject({ status: "applied" });
		const floorBefore = await executor.query<{ protocol_floor: number | bigint }>(
			`SELECT protocol_floor FROM ${quoteIdentifier(["main", tables.admission])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(Number(floorBefore.rows[0]?.protocol_floor)).toBe(1);
		const facade = createSqliteGroupGraphFacade({
			executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor: ada,
				commands: graphCommands,
				integrity: bootstrap,
				policyStore: store,
				sharing,
				identity: projection,
				registry: (tx) => ({
					async readEndpoint(group: ResourceRef) {
						return directoryReader.readEndpoint({ executor: tx, tenantId: tenant, group });
					},
				}),
			},
		});
		expect(await facade.activate(tenant)).toMatchObject({ effect: "activated" });
		expect(
			await facade.link(tenant, { type: "team", id: "child" }, { type: "team", id: "parent" }),
		).toMatchObject({
			effect: "change",
		});
		expect(
			await facade.link(tenant, { type: "team", id: "leaf" }, { type: "team", id: "blocker" }),
		).toMatchObject({
			effect: "change",
		});
		const member = quoteIdentifier(["main", names.member]);
		await executor.query(
			`INSERT INTO ${member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'folder-1', 'team', 'parent', 'editor', ?, 'user', 'ada'),
       (?, 'folder-1', 'user', 'ned', 'editor', ?, 'user', 'ada')`,
			[tenant, Date.now(), tenant, Date.now()],
		);
		const incarnation = String(
			(
				await executor.query<{ incarnation_id: string }>(
					`SELECT incarnation_id FROM ${quoteIdentifier(["main", names.owner])} WHERE resource_id = 'folder-1'`,
				)
			).rows[0]?.incarnation_id,
		);
		const authority = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "protected-combined",
			authorityEpoch: "epoch-1",
			journalPrefix: "protected",
			managed: {
				target: {
					schema: "main",
					table: "folder",
					userColumns: ["workspace_id", "id", "version", "visibility", "rolebook_sharing_revision"],
				},
				fields: [{ field: "visibility", column: "visibility", codec: "text" as const }],
			},
		});
		const intent = {
			resource: { type: "folder", id: "folder-1" },
			action: "update",
			incarnationId: incarnation,
			idempotencyKey: "combined-ancestor",
			payload: {},
			postVersion: "v2",
		};
		const committed = await authority
			.forScope({ tenantId: tenant, actor: bea })
			.withAuthorizedTransaction(intent, async (guard) => {
				await guard.executor.query(
					`UPDATE folder SET version = 'v2' WHERE workspace_id = ? AND id = ?`,
					[tenant, guard.resource.ref.id],
				);
				return { version: "v2" };
			});
		expect(committed.status).toBe("committed");
		expect(committed.receipt.metadata.schemaVersion).toBe(2);
		const replay = await authority.forScope({ tenantId: tenant, actor: bea }).lookupReceipt(intent);
		expect(replay).toEqual(committed.receipt);
		const denied = await workerRefusal(
			authority
				.forScope({ tenantId: tenant, actor: ned })
				.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: "combined-deny", postVersion: "v3" },
					async () => ({ version: "v3" }),
				),
		);
		expect(denied).toBeInstanceOf(ProtectedWriteDeniedError);
		expect(
			(
				await executor.query<{ version: string }>(
					`SELECT version FROM folder WHERE id = 'folder-1'`,
				)
			).rows[0]?.version,
		).toBe("v2");
		expect(
			Number(
				(
					await executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM protected_receipt_v1 WHERE idempotency_key = 'combined-deny'`,
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(0);
		const removed = await workerRefusal(
			authority.forScope({ tenantId: tenant, actor: bea }).withManagedDelete({
				resource: intent.resource,
				action: "delete",
				incarnationId: incarnation,
				idempotencyKey: "combined-delete",
				expectedVersion: "v2",
			}),
		);
		expect(removed).toMatchObject({ reason: "enrolled" });
		const lifecycle = await workerRefusal(
			adapter.initializeResource({
				tenantId: tenant,
				resourceId: "folder-new",
				owner: ada,
				actor: ada,
				occurredAt: new Date(),
			}),
		);
		expect(lifecycle).toMatchObject({ reason: "enrolled" });
		const flat = createSqliteSharingAdapter({
			executor,
			resource: family.descriptor,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const flatSharing = await createVersionedSharing({
			definition: defineSharing({
				policy: combined,
				resources: {
					folder: {
						adapter: flat,
						ownershipRole: "folder_owner",
						memberRoles: { editor: "folder_editor" },
						actions: {
							read: "folder:read",
							update: "folder:update",
							delete: "folder:delete",
							move: "folder:move",
						},
						management: {
							members: "folder:manage",
							invitations: "folder:manage",
							ownership: "folder:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const flatAuthority = createSqliteProtectedWriteAdapter({
			adapter: flat,
			sharing: flatSharing,
			identity: projection.identity,
			environmentId: "protected-combined",
			authorityEpoch: "epoch-1",
			journalPrefix: "protected",
		});
		await executor.query(`ALTER TABLE protected_receipt_v1 RENAME TO protected_receipt_hidden`);
		const flatLookup = await workerRefusal(
			flatAuthority.forScope({ tenantId: tenant, actor: bea }).lookupReceipt(intent),
		);
		expect(flatLookup).toMatchObject({ reason: "profile_mismatch" });
		await executor.query(`ALTER TABLE protected_receipt_hidden RENAME TO protected_receipt_v1`);
		expect(
			await authority.forScope({ tenantId: tenant, actor: bea }).lookupReceipt(intent),
		).toEqual(committed.receipt);
	} finally {
		await executor.close();
	}
}, 60_000);

test("a flat managed batch proves the writer barrier and graph absence before the journal", async () => {
	const statements: string[] = [];
	const database = new Database(":memory:");
	const traced = {
		prepare(sql: string) {
			statements.push(sql);
			return database.prepare(sql);
		},
		get inTransaction() {
			return database.inTransaction;
		},
	};
	const executor = createBunSqliteExecutor(
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		() => retainedHandleForFaultInjection(traced),
	);
	const flatPolicy = definePolicy({
		resources: {
			tenant_admin: { actions: [...graphActions] },
			project: { actions: ["read", "update", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: graphActions.map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:update" },
					{ effect: "allow" as const, permission: "project:manage" },
				],
			},
			project_editor: {
				scope: "project",
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:update" },
				],
			},
		},
	});
	const tables = hierarchyControlTables();
	const names = sharingTables(project);
	database.exec(`CREATE TABLE project (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	database.run(
		`INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, 'project-flat', 'v1', 'private')`,
		[tenant],
	);
	for (const migration of createResourceSharingMigrations(project)) database.exec(migration.sql);
	for (const migration of createHierarchyControlMigrations()) database.exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) database.exec(migration.sql);
	database.exec(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	database.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	database.exec(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	database.run(
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'ada', 1, 1, ?, '[]', '{}', NULL)`,
		[tenant, JSON.stringify([assignment(ada, "control", { type: "tenant_admin", id: "admin" })])],
	);
	try {
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: [tables.prefix],
		});
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		const store = createSqlitePolicyStore({ executor });
		expect(await publish(store, flatPolicy)).toMatchObject({ status: "activated" });
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const bootstrapDescriptor = {
			resourceType: "tenant_admin",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		} as const;
		const bootstrap = createSqliteBootstrapIntegrity({
			policyStore: { tablePrefix: "rolebook" },
			descriptor: bootstrapDescriptor,
		});
		const flat = createSqliteSharingAdapter({
			executor,
			resource: project,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const sharingFor = (adapter: ReturnType<typeof createSqliteSharingAdapter>) =>
			createVersionedSharing({
				definition: defineSharing({
					policy: flatPolicy,
					resources: {
						project: {
							adapter,
							ownershipRole: "project_owner",
							memberRoles: { editor: "project_editor" },
							actions: { read: "project:read", update: "project:update" },
							management: {
								members: "project:manage",
								invitations: "project:manage",
								ownership: "project:manage",
							},
						},
					},
				}),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						throw new Error("External identity forbidden");
					},
				},
				invitationTokens: createHmacInvitationTokens(invitationKey),
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
		const flatSharing = await sharingFor(flat);
		expect(
			await flat.initializeResource({
				tenantId: tenant,
				resourceId: "project-flat",
				owner: ada,
				actor: ada,
				occurredAt: new Date(),
			}),
		).toBe("applied");
		const authorityFor = (
			adapter: ReturnType<typeof createSqliteSharingAdapter>,
			sharing: Awaited<ReturnType<typeof sharingFor>>,
		) =>
			createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "protected-flat-batch",
				authorityEpoch: "epoch",
				journalPrefix: "protected",
				managed: {
					target: {
						schema: "main",
						table: "project",
						userColumns: [
							"workspace_id",
							"id",
							"version",
							"visibility",
							"rolebook_sharing_revision",
						],
					},
					fields: [{ field: "visibility", column: "visibility", codec: "text" as const }],
				},
			});
		const flatAuthority = authorityFor(flat, flatSharing);
		const incarnation = String(
			(
				await executor.query<{ incarnation_id: string }>(
					`SELECT incarnation_id FROM ${quoteIdentifier(["main", names.owner])} WHERE resource_id = 'project-flat'`,
				)
			).rows[0]?.incarnation_id,
		);
		const batch = {
			idempotencyKey: "batch-before-graph",
			updates: [
				{
					resource: { type: "project", id: "project-flat" },
					action: "update",
					incarnationId: incarnation,
					expectedVersion: "v1",
					postVersion: "v2",
					patch: { visibility: "flat" },
				},
			],
		};
		const writeBody = () => {
			const start = statements.lastIndexOf("BEGIN IMMEDIATE");
			expect(start).toBeGreaterThanOrEqual(0);
			const end = statements.findIndex(
				(sql, index) => index > start && (sql === "COMMIT" || sql === "ROLLBACK"),
			);
			return statements.slice(start, end === -1 ? undefined : end);
		};
		statements.length = 0;
		expect(
			(await flatAuthority.forScope({ tenantId: tenant, actor: ada }).withManagedUpdates(batch))
				.status,
		).toBe("committed");
		const committed = writeBody();
		const at = (sql: readonly string[], fragment: string) =>
			sql.findIndex((line) => line.includes(fragment));
		const barrier = at(committed, tables.barrier);
		const absent = at(committed, tables.groupGraph);
		const journal = at(committed, "protected_receipt_v1");
		expect(barrier).toBeGreaterThanOrEqual(0);
		expect(absent).toBeGreaterThan(barrier);
		expect(journal).toBeGreaterThan(absent);
		expect(
			Number(
				(
					await executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM ${quoteIdentifier(["main", tables.groupGraph])}`,
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(0);
		const graphAdapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				integrity: bootstrap,
				directory: {
					async readDirectTeams() {
						return [];
					},
					async readEndpoint() {
						return { present: false as const };
					},
				},
			},
		});
		const commands = defineGroupGraphCommands(flatPolicy, {
			bootstrapType: "tenant_admin",
			actions: {
				activate: "tenant_admin:graph_activate",
				link: "tenant_admin:graph_link",
				unlink: "tenant_admin:graph_unlink",
				repairUnlink: "tenant_admin:graph_repair_unlink",
				heightRepair: "tenant_admin:graph_height_repair",
				release: "tenant_admin:graph_release",
			},
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
		});
		const facade = createSqliteGroupGraphFacade({
			executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor: ada,
				commands,
				integrity: bootstrap,
				policyStore: store,
				sharing: await sharingFor(graphAdapter),
				identity: projection,
				registry: () => ({
					async readEndpoint() {
						return { present: false as const };
					},
				}),
			},
		});
		expect(await facade.activate(tenant)).toMatchObject({ effect: "activated" });
		const refused = await workerRefusal(
			flatAuthority.forScope({ tenantId: tenant, actor: ada }).withManagedUpdates(batch),
		);
		expect(refused).toMatchObject({ reason: "profile_mismatch" });
		expect(
			(
				await executor.query<{ visibility: string; version: string }>(
					`SELECT visibility, version FROM project WHERE id = 'project-flat'`,
				)
			).rows[0],
		).toEqual({ visibility: "flat", version: "v2" });
		statements.length = 0;
		const graphAuthority = authorityFor(graphAdapter, await sharingFor(graphAdapter));
		expect(
			(await graphAuthority.forScope({ tenantId: tenant, actor: ada }).withManagedUpdates(batch))
				.status,
		).toBe("replayed");
		const replayed = writeBody();
		expect(at(replayed, tables.barrier)).toBeGreaterThanOrEqual(0);
		expect(at(replayed, tables.groupGraph)).toBeGreaterThan(at(replayed, tables.barrier));
		expect(at(replayed, "protected_receipt_v1")).toBeGreaterThan(at(replayed, tables.groupGraph));
	} finally {
		database.close();
	}
});
