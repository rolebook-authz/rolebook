/**
 * Managed delete and managed move on hierarchy-enrolled tenants on SQLite, through the public
 * entry points (`enableSqliteInheritedReads`, `createSqliteHierarchyControl`,
 * `createSqliteProtectedWriteAdapter` with its `hierarchy` option), on each first-party executor:
 * bun:sqlite, libSQL and the worker executor. The shared contract owns the cases; this file owns
 * storage and the three driver-level seams (a busy failure at the in-write journal lookup, a
 * delay and a pause before the final seal).
 *
 * The bun:sqlite driver is synchronous, so its seams sleep synchronously and its pause is
 * released at once: one connection serializes every transaction there, so the race case checks
 * the same ordering without a real pause.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	createDelegationGrantModel,
	createDelegationFactRegistry,
	generateListingCursorKey,
	type RestoreEpochAuthority,
} from "@rolebook/sharing";
import { createDelegationGrantService } from "@rolebook/sharing";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	hierarchyConfigurationGeneration,
	policyDigest,
	type PolicyStore,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { sharingInheritanceContractCommands } from "@rolebook/sharing-testkit";
import {
	type ProtectedStructureFixture,
	protectedStructureContract,
	protectedStructureOperator,
	protectedStructurePolicy,
	protectedStructureResources,
	protectedStructureTenants,
	PROTECTED_STRUCTURE_ROOTS,
	type Ref,
} from "../../sharing-testkit/prototypes/protected-structure/contract.js";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import { bunQueryWorkerHost } from "../src/bun-query-host.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyPolicyCatalogRegistration,
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applySqliteDelegationMigrations,
	applySqliteDecisionEventMigrations,
	createResourceSharingMigrations,
	createSqliteBootstrapIntegrity,
	createSqliteHierarchyControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteSharingAdapter,
	enableSqliteInheritedReads,
	hierarchyControlTables,
	runSqliteHierarchyInventory,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { sharingTables } from "../src/schema.js";
import { withImmediateRetry, type ImmediateSqliteTransaction } from "../src/sql.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { hierarchyFamily } from "./support.js";

type Driver = "bun" | "libsql" | "worker";

const policy = definePolicy(protectedStructurePolicy as never);
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const EPOCH = "epoch-1";
const JOURNAL = "psw";
const control = hierarchyControlTables();
const isLookup = (sql: string) =>
	sql.trim().startsWith("SELECT operation, payload_digest, receipt_id");
const isSeal = (sql: string) => sql.includes("WITH clock AS MATERIALIZED");
const busy = () =>
	Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY", errno: 5 });

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("the generic identity adapter must not be reached");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};
const hostile = {
	async resolvePrincipalInTransaction(): Promise<never> {
		throw new Error("the generic identity resolver must not run on the enrolled route");
	},
};

async function publish(store: PolicyStore) {
	const digest = policyDigest(policy);
	const at = new Date();
	const actor = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: actor },
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor,
			occurredAt: at,
		},
	} as never);
	const pointer = await store.readActivePointer();
	await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: actor,
		audit: { id: crypto.randomUUID(), action: "policy.activated", digest, actor, occurredAt: at },
	} as never);
}

/**
 * Statement seams. `async` seams run on libSQL and the worker; on bun:sqlite each seam's `sync`
 * form runs inside `prepare`.
 */
interface Seam {
	readonly match: (sql: string, nth: number) => boolean;
	readonly run: () => Promise<void>;
	readonly sync: () => void;
	/** Replace the statement's outcome with this error (after `run`). */
	readonly fail?: () => Error;
}

/**
 * `unusual`: the folder table carries an application column named like an internal alias, a large
 * attachment the descriptor's `resourceColumns` leaves out, and a version column without a type,
 * so a version may be stored as INTEGER (all legitimate under the descriptor contract).
 */
async function createFixture(
	driver: Driver,
	options: {
		readonly unusual?: boolean;
		guardedOwner?: boolean;
		refuseRollback?: () => boolean;
	} = {},
): Promise<ProtectedStructureFixture & { readonly raw: Database }> {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-enrolled-structure-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const raw = new Database(path);
	raw.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000");
	const plainFolder = hierarchyFamily("folder");
	const families = {
		folder: options.unusual
			? {
					schema: `CREATE TABLE folder (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version NOT NULL,
  visibility TEXT NOT NULL, "__rolebook_exact" TEXT, "__rolebook_exact_cells" TEXT, attachment TEXT,
  PRIMARY KEY (workspace_id, id))`,
					descriptor: {
						...plainFolder.descriptor,
						resourceColumns: ["visibility", "__rolebook_exact", "__rolebook_exact_cells"],
					},
				}
			: plainFolder,
		document: hierarchyFamily("document"),
	};
	for (const family of Object.values(families)) {
		raw.run(family.schema);
		for (const migration of createResourceSharingMigrations(family.descriptor))
			raw.run(migration.sql);
		raw.run(`ALTER TABLE ${family.descriptor.table} ADD COLUMN title TEXT NOT NULL DEFAULT ''`);
	}
	raw.run(`ALTER TABLE document ADD COLUMN parent_id TEXT`);
	// `flat_parent_id` serves only the folder writer's flat move descriptor, never an enrolled move.
	raw.run(`ALTER TABLE folder ADD COLUMN flat_parent_id TEXT`);
	raw.run(`CREATE TABLE tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`);
	raw.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	const setIdentity: ProtectedStructureFixture["setIdentity"] = async (
		tenantId,
		subject,
		assignments,
		expiresAt,
	) => {
		raw.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, ?, '[]', '{}', ?)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET revision = revision + 1,
  assignments = excluded.assignments, expires_at = excluded.expires_at`,
			[
				tenantId,
				subject.type,
				subject.id,
				JSON.stringify(
					assignments.map(([role, resource, appliesTo]) => ({
						subject: { type: subject.type, id: subject.id },
						role,
						scope: { resource, appliesTo },
					})),
				),
				expiresAt?.getTime() ?? null,
			],
		);
	};
	const tenants = [protectedStructureTenants.primary, protectedStructureTenants.secondary];
	for (const tenantId of tenants) {
		raw.run(
			"INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
			[tenantId],
		);
		await setIdentity(tenantId, protectedStructureOperator, [
			["tenant_operator", { type: "tenant_admin", id: "admin" }, "self"],
			...PROTECTED_STRUCTURE_ROOTS.flatMap((id) =>
				(["self", "descendants"] as const).map(
					(appliesTo) => ["structure_admin", { type: "folder", id }, appliesTo] as const,
				),
			),
		]);
	}

	const seams: Seam[] = [];
	const counts = new Map<Seam, number>();
	/** The first matching seam for `sql`, removed once it fires. */
	const take = (sql: string): Seam | undefined => {
		for (const seam of seams) {
			const nth = (counts.get(seam) ?? 0) + (isLookup(sql) ? 1 : 0);
			counts.set(seam, nth);
			if (seam.match(sql, nth)) {
				seams.splice(seams.indexOf(seam), 1);
				return seam;
			}
		}
		return undefined;
	};
	/** Run before the next transaction start that `match` accepts (the 1-based start count). */
	const begins: { match: (nth: number) => boolean; run: () => Promise<void> }[] = [];
	let started = 0;
	const takeBegin = () => {
		started += 1;
		const index = begins.findIndex((seam) => seam.match(started));
		return index < 0 ? undefined : begins.splice(index, 1)[0];
	};
	/** The seam for the next transaction start, taken without counting a start. */
	const takeBeforeNextBegin = () => {
		const index = begins.findIndex((seam) => seam.match(started + 1));
		return index < 0 ? undefined : begins.splice(index, 1)[0];
	};
	let executor: Parameters<typeof createSqliteSharingAdapter>[0]["executor"];
	let close = async () => {};
	if (driver === "bun") {
		const db = new Database(path);
		// The executor retries busy itself; the raw reader above is its only other connection.
		db.exec(
			"PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL",
		);
		executor = createBunSqliteExecutor(() =>
			// Fault injection: the test keeps the handle (see retained-handle.mjs).
			retainedHandleForFaultInjection(db, {
				prepare(sql: string) {
					const seam = take(sql);
					if (seam) {
						seam.sync();
						if (seam.fail) throw seam.fail();
					}
					return db.prepare(sql);
				},
			}),
		);
		close = async () => db.close();
	} else if (driver === "libsql") {
		const client = createClient({ url: `file:${path}` });
		const seamed = async (statement: unknown, execute: () => Promise<unknown>) => {
			const sql =
				typeof statement === "string" ? statement : (statement as { sql?: string } | null)?.sql;
			const seam = typeof sql === "string" ? take(sql) : undefined;
			if (seam) {
				await seam.run();
				if (seam.fail) throw seam.fail();
			}
			return execute();
		};
		const wrapped = new Proxy(client, {
			get(target, key) {
				if (key === "transaction")
					return async (...args: Parameters<typeof client.transaction>) => {
						// The executor begins inside its idle-connection turn, where an action that
						// begins a transaction of its own would wait for this turn to end. The seam for
						// the next start runs once this transaction commits, before that start.
						takeBegin();
						const tx = await target.transaction(...args);
						return new Proxy(tx, {
							get(transaction, property) {
								if (property === "execute")
									return (statement: never) =>
										seamed(statement, () => transaction.execute(statement));
								if (property === "commit")
									return async () => {
										await transaction.commit();
										await takeBeforeNextBegin()?.run();
									};
								const item = Reflect.get(transaction, property);
								return typeof item === "function" ? item.bind(transaction) : item;
							},
						});
					};
				if (key === "execute")
					return (statement: never) => seamed(statement, () => target.execute(statement));
				const item = Reflect.get(target, key);
				return typeof item === "function" ? item.bind(target) : item;
			},
		});
		executor = createLibsqlExecutor(() => wrapped);
		close = async () => client.close();
	} else {
		executor = createBunSqliteQueryExecutorWithHost(
			{ filename: path, maxConnections: 3 },
			(filename, events) => {
				const handle = bunQueryWorkerHost(filename, events);
				return {
					...handle,
					post(message) {
						let request: { id?: number; op?: string; sql?: string } = {};
						try {
							request = JSON.parse(String(message)) as typeof request;
						} catch {
							request = {};
						}
						if (request.op === "rollback" && options.refuseRollback?.()) {
							events.message(
								JSON.stringify({
									id: request.id,
									ok: false,
									error: { type: "state" },
									inTransaction: true,
								}),
							);
							return;
						}
						if (request.op === "begin") {
							const before = takeBegin();
							if (before) {
								void before.run().then(() => handle.post(message));
								return;
							}
						}
						const seam =
							typeof request.sql === "string" && request.op === "tx-query"
								? take(request.sql)
								: undefined;
						if (!seam) return handle.post(message);
						void seam.run().then(() => {
							if (!seam.fail) return handle.post(message);
							// The statement never reaches the worker: its answer is the driver's busy error.
							events.message(
								JSON.stringify({
									id: request.id,
									ok: false,
									error: {
										type: "sql",
										name: "SQLiteError",
										message: "database is locked",
										code: "SQLITE_BUSY",
										errno: 5,
									},
									inTransaction: true,
								}),
							);
						});
					},
				};
			},
		);
		close = async () => (executor as unknown as { close(): Promise<void> }).close();
	}
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [control.prefix],
	});
	await applyProtectedWriteMigrations(executor, { tablePrefix: JOURNAL });
	const store = createSqlitePolicyStore({ executor });
	await publish(store);
	const bootstrap = createSqliteBootstrapIntegrity({
		controlPrefix: control.prefix,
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
	let forbidFlat = false;
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const delegationConfig = { tablePrefix: "delegated" };
	await applySqliteDelegationMigrations(executor, delegationConfig);
	await applySqliteDecisionEventMigrations(executor, delegationConfig);
	const adapterFor = (type: "folder" | "document") =>
		createSqliteSharingAdapter({
			executor,
			resource: { ...families[type].descriptor, delegation: delegationConfig },
			lockEligibleSubjects: (input) => {
				if (forbidFlat) throw new Error("Unexpected flat eligibility fence");
				return projection.lockEligibleSubjects(input);
			},
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: createSqlitePolicyFence(),
			pageIdentity: { source: remote, resolver: projection.identity },
		});
	const adapters = { folder: adapterFor("folder"), document: adapterFor("document") };
	const definition = defineSharing({
		policy,
		resources: {
			folder: { ...protectedStructureResources.folder, adapter: adapters.folder },
			document: {
				...protectedStructureResources.document,
				...(options.guardedOwner && { ownershipRole: "guarded_owner" }),
				adapter: adapters.document,
			},
		} as never,
	});
	const commands = sharingInheritanceContractCommands as never;
	const configurationGeneration = hierarchyConfigurationGeneration({
		label: "structure",
		definition,
		commands,
	});
	enableSqliteInheritedReads({
		definition,
		commands,
		configurationGeneration,
		authorityEpoch: EPOCH,
		identity: projection,
		bootstrap,
	});
	const sharing = await createVersionedSharing({
		definition,
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: store,
	} as never);
	const hierarchy = createSqliteHierarchyControl({
		sharing: sharing as never,
		policy,
		commands,
		bootstrap,
		authorityEpoch: EPOCH,
		configurationGeneration,
		immediateRetry: { attempts: 3, backoffMs: () => 0 },
	} as never);
	for (const tenantId of tenants) {
		const as = hierarchy.forTenant({ tenantId, actor: protectedStructureOperator });
		expect(await as.enroll({ idempotencyKey: `enroll-${tenantId}` })).toMatchObject({
			status: "enrolled",
		});
		let inventory: { readonly status: string } = { status: "progress" };
		for (let batch = 0; batch < 20 && inventory.status === "progress"; batch += 1)
			inventory = await runSqliteHierarchyInventory(hierarchy, tenantId);
		expect(inventory).toMatchObject({ status: "complete" });
		expect(await as.activate({ idempotencyKey: `activate-${tenantId}` })).toMatchObject({
			status: "activated",
		});
	}
	const columns = (table: string) =>
		(raw.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
	/** The folder writer also carries a flat descriptor (its parent: the bootstrap table). */
	const flatMove = {
		parentIdColumn: "flat_parent_id",
		parent: {
			resourceType: "tenant_admin",
			schema: "main",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
			userColumns: ["workspace_id", "id", "version", "incarnation"],
			fields: [],
		},
		sourceAction: "remove",
		destinationAction: "add",
	};
	// A second Sharing instance over the same definition, adapters and store, with its own control.
	const otherSharing = await createVersionedSharing({
		definition,
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: store,
	} as never);
	const otherControl = createSqliteHierarchyControl({
		sharing: otherSharing as never,
		policy,
		commands,
		bootstrap,
		authorityEpoch: EPOCH,
		configurationGeneration,
	} as never);
	const permissions = [
		"document:delete",
		"document:move",
		"document:manage",
		"folder:move",
		"folder:remove",
		"folder:add",
		"folder:manage",
	];
	const service = createDelegationGrantService({
		receivingAudience: "writes",
		registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
		model: createDelegationGrantModel({
			delegableOperations: (
				[
					"protected.update",
					"managed.update",
					"managed.updates",
					"managed.delete",
					"managed.move",
				] as const
			).flatMap((profile) => permissions.map((permission) => ({ profile, permission }))),
		}),
	});
	const source: RestoreEpochAuthority = {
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
	const delegatedAttempts = {
		source,
		key: generateListingCursorKey(),
		application: "tests",
		authoritySet: "sharing",
		now: Date.now,
	};
	const resolveAnchor = async (tx: ImmediateSqliteTransaction, tenantId: string, ref: Ref) => {
		const table = tablesOf(ref).owner;
		const row = (
			await tx.query(`SELECT incarnation_id FROM ${table} WHERE tenant_id=? AND resource_id=?`, [
				tenantId,
				ref.id,
			])
		).rows[0];
		return typeof row?.incarnation_id === "string"
			? { incarnationId: row.incarnation_id }
			: undefined;
	};
	const delegatedWriteAuthority = { service, resolveAnchor };
	const writer = (
		type: "folder" | "document",
		changes: {
			readonly authorityEpoch?: string;
			readonly unmanaged?: boolean;
			readonly control?: unknown;
			readonly flatMove?: boolean;
		} = {},
	) =>
		createSqliteProtectedWriteAdapter({
			delegatedAttempts,
			delegatedWriteAuthority,
			adapter: adapters[type],
			sharing: sharing as never,
			identity: hostile,
			environmentId: "structure",
			authorityEpoch: changes.authorityEpoch ?? EPOCH,
			journalPrefix: JOURNAL,
			maxLifetimeMs: 20_000,
			...(changes.unmanaged
				? {}
				: {
						managed: {
							target: { table: type, userColumns: columns(type) },
							fields: [{ field: "title", column: "title", codec: "text" }],
						} as never,
					}),
			...(type === "folder" && !options.unusual ? { managedMove: flatMove as never } : {}),
			...(changes.flatMove
				? { managedMove: { ...flatMove, parentIdColumn: "parent_id" } as never }
				: {}),
			hierarchy: {
				control: (changes.control ?? hierarchy) as never,
				...(type === "document" ? { parentIdColumn: "parent_id" } : {}),
			},
		});
	const writers = { folder: writer("folder"), document: writer("document") };
	const tablesOf = (ref: Ref) =>
		sharingTables(families[ref.type as "folder" | "document"].descriptor);
	const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
	return {
		forbidFlatEligibility(forbidden) {
			forbidFlat = forbidden;
		},
		async admissionState(tenantId) {
			return String(
				(
					raw.query(`SELECT state FROM ${control.admission} WHERE tenant_id=?`).get(tenantId) as {
						state: string;
					}
				).state,
			);
		},
		async setOwner(tenantId, ref, subject) {
			raw
				.query(
					`UPDATE ${tablesOf(ref).owner} SET subject_type=?,subject_id=? WHERE tenant_id=? AND resource_id=?`,
				)
				.run(subject.type, subject.id, tenantId, ref.id);
		},
		async installDestinationDeny() {
			raw.exec(
				`CREATE TRIGGER destination_deny AFTER UPDATE OF parent_id ON ${control.link} BEGIN UPDATE ${tablesOf({ type: "folder", id: "f2" }).member} SET role='no_move' WHERE tenant_id=NEW.tenant_id AND resource_id='f2' AND subject_id='agent'; END;`,
			);
		},
		async updateVersion(tx, tenantId, ref) {
			await tx.query("UPDATE document SET version='v2' WHERE workspace_id=? AND id=?", [
				tenantId,
				ref.id,
			]);
			return { updated: true };
		},
		async issueWrite(tenantId, subject, actor, anchors, profile) {
			return withImmediateRetry(executor, async (tx) => {
				const store = adapters.document.delegation;
				if (!store) throw new Error("Missing delegation store");
				const session = await store.grantSession(tx);
				const now = await session.sealInstant();
				const bounds = [];
				for (const resource of anchors) {
					const resolved = await resolveAnchor(tx, tenantId, resource);
					if (!resolved) throw new Error("Missing anchor");
					bounds.push({ resource, ...resolved, appliesTo: "descendants" });
				}
				const result = await service.issueRoot({
					session,
					tenantId,
					trustedActor: subject,
					dispatch: { mode: "direct" },
					eligible: async () => true,
					policy,
					resolveAnchor: (ref) => resolveAnchor(tx, tenantId, ref),
					request: {
						delegate: actor,
						audience: "writes",
						maxOnwardHops: 0,
						bounds: {
							operations: permissions.map((permission) => ({
								profile,
								permission,
								fields: { resourceWide: true, exact: ["title"] },
							})),
							anchors: bounds,
							modes: ["write"],
							notBefore: now - 1,
							expiresAt: now + 60000,
						},
					},
				});
				if (!result.ok) throw new Error(result.reason);
				return {
					dispatch: {
						mode: "delegated",
						actor,
						representedSubject: subject,
						grantId: result.grant.id,
						audience: "writes",
					},
				};
			});
		},
		async create(tenantId, resource, parent) {
			const result = await hierarchy
				.forTenant({ tenantId, actor: protectedStructureOperator })
				.structure.create({
					resource,
					parent,
					occurredAt: new Date(),
					async createResource(tx) {
						await tx.query(
							resource.type === "document"
								? `INSERT INTO document (workspace_id, id, version, visibility, parent_id) VALUES (?, ?, 'v1', 'private', ?)`
								: `INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
							resource.type === "document"
								? [tenantId, resource.id, parent?.id ?? null]
								: [tenantId, resource.id],
						);
						return "applied";
					},
				});
			if (result.status !== "applied")
				throw new Error(`create ${resource.id}: ${JSON.stringify(result)}`);
		},
		async grant(tenantId, scope, subject, role, expiresAt) {
			raw.run(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, '[]', '[]', '{}', NULL) ON CONFLICT DO NOTHING`,
				[tenantId, subject.type, subject.id],
			);
			const result = await sharing
				.forTenant({ tenantId, actor: protectedStructureOperator })
				.execute({
					kind: "grantRole",
					resource: scope,
					subject,
					role,
					...(expiresAt ? { expiresAt } : {}),
					idempotencyKey: crypto.randomUUID(),
				} as never);
			if (!result.ok) throw new Error(`grant: ${JSON.stringify(result)}`);
		},
		async revoke(tenantId, scope, subject) {
			const result = await sharing
				.forTenant({ tenantId, actor: protectedStructureOperator })
				.execute({
					kind: "revokeMember",
					resource: scope,
					subject,
					idempotencyKey: crypto.randomUUID(),
				} as never);
			if (!result.ok) throw new Error(`revoke: ${JSON.stringify(result)}`);
		},
		setIdentity,
		writer: (type, tenantId, actor) => writers[type].forScope({ tenantId, actor }) as never,
		async link(tenantId, ref) {
			const row = raw
				.query(
					`SELECT parent_type, parent_id, subtree_height FROM ${control.link} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				)
				.get(tenantId, ref.type, ref.id) as {
				parent_type: string | null;
				parent_id: string | null;
				subtree_height: number;
			} | null;
			if (!row) return undefined;
			return {
				parent:
					row.parent_type === null ? null : { type: row.parent_type, id: String(row.parent_id) },
				height: Number(row.subtree_height),
			};
		},
		async row(tenantId, ref) {
			const row = raw
				.query(
					`SELECT version, ${ref.type === "document" ? "parent_id" : "NULL AS parent_id"}, CAST(rolebook_sharing_revision AS TEXT) AS revision FROM ${ref.type} WHERE workspace_id = ? AND id = ?`,
				)
				.get(tenantId, ref.id) as {
				version: string;
				parent_id: string | null;
				revision: string;
			} | null;
			return row
				? { version: row.version, parentId: row.parent_id, sharingRevision: row.revision }
				: undefined;
		},
		async incarnation(tenantId, ref) {
			const row = raw
				.query(
					`SELECT incarnation_id FROM ${tablesOf(ref).owner} WHERE tenant_id = ? AND resource_id = ?`,
				)
				.get(tenantId, ref.id) as { incarnation_id: string } | null;
			return String(row?.incarnation_id);
		},
		async liveSharingRows(tenantId, ref) {
			const tables = tablesOf(ref);
			let count = 0;
			for (const name of [tables.owner, tables.member, tables.invitation, tables.idempotency])
				count += Number(
					(
						raw
							.query(`SELECT count(*) AS n FROM ${name} WHERE tenant_id = ? AND resource_id = ?`)
							.get(tenantId, ref.id) as { n: number }
					).n,
				);
			return count;
		},
		async receipts(tenantId) {
			return Number(
				(
					raw
						.query(`SELECT count(*) AS n FROM ${JOURNAL}_receipt_v1 WHERE scope_id = ?`)
						.get(tenantId) as { n: number }
				).n,
			);
		},
		async outbox(tenantId) {
			return (
				raw
					.query(
						`SELECT o.kind, o.payload FROM ${JOURNAL}_outbox_v1 o JOIN ${JOURNAL}_receipt_v1 r ON r.environment_id = o.environment_id AND r.receipt_id = o.receipt_id WHERE r.scope_id = ? ORDER BY o.created_at, o.event_id`,
					)
					.all(tenantId) as { kind: string; payload: string }[]
			).map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload) as unknown }));
		},
		failNextWriteSeal(pauseMs) {
			let failedAt = 0;
			seams.push({
				match: (sql) => isSeal(sql),
				run: async () => {
					await sleep(pauseMs);
					failedAt = Date.now();
				},
				sync: () => {
					Bun.sleepSync(pauseMs);
					failedAt = Date.now();
				},
				fail: busy,
			});
			return { fired: () => failedAt > 0, failedAt: () => failedAt };
		},
		beforeNextWrite(action) {
			// One serialized bun:sqlite connection: the action simply starts first.
			if (driver === "bun") return action();
			let settle!: () => void;
			const settled = new Promise<void>((resolve) => {
				settle = resolve;
			});
			// The preliminary read is the next transaction start; the write is the one after it.
			const from = started;
			begins.push({
				match: (nth) => nth === from + 2,
				run: async () => {
					try {
						await action();
					} finally {
						settle();
					}
				},
			});
			return settled;
		},
		async corruptHeight(tenantId, ref, height) {
			raw.run(
				`UPDATE ${control.link} SET subtree_height = ? WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[height, tenantId, ref.type, ref.id],
			);
		},
		async rawVersion(tenantId, ref, version) {
			raw.run(`UPDATE ${ref.type} SET version = ? WHERE workspace_id = ? AND id = ?`, [
				version,
				tenantId,
				ref.id,
			]);
		},
		construct(variant) {
			if (variant === "bound") return writer("document");
			if (variant === "epoch") return writer("document", { authorityEpoch: "epoch-other" });
			if (variant === "unmanaged") return writer("document", { unmanaged: true });
			if (variant === "foreign-sharing") return writer("document", { control: otherControl });
			return writer("document", { control: {} });
		},
		folderHasFlatMove: true,
		rawVersionRefusal:
			driver === "libsql" ? "PROTECTED_WRITE_DENIED" : "PROTECTED_WRITE_POSTCONDITION_FAILED",
		writerWithFlatMove: (tenantId, actor) =>
			writer("document", { flatMove: true }).forScope({ tenantId, actor }) as never,
		raw,
		delayBeforeSeal(ms) {
			seams.push({
				match: (sql) => isSeal(sql),
				run: () => sleep(ms),
				sync: () => Bun.sleepSync(ms),
			});
		},
		holdBeforeSeal() {
			let reach!: () => void;
			let release!: () => void;
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			seams.push({
				match: (sql) => isSeal(sql),
				run: async () => {
					reach();
					await released;
				},
				sync: () => reach(),
			});
			return { reached, release };
		},
		async close() {
			await close();
			raw.close();
		},
	};
}

for (const driver of ["bun", "libsql", "worker"] as const)
	describe(`enrolled managed delete and move (SQLite ${driver})`, () => {
		for (const contractCase of protectedStructureContract({
			create: (options) => createFixture(driver, options),
		}))
			test(contractCase.name, () => contractCase.run(), 120_000);
	});

const folderRef = (id: string) => ({ type: "folder", id });
const documentRef = (id: string) => ({ type: "document", id });
const A = protectedStructureTenants.primary;
const outcome = (promise: Promise<unknown>) =>
	promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({
			ok: false as const,
			error: error as { code?: string; reason?: string },
		}),
	);

/** r1 → {f1 → d1, f2}: a document move from f1 to f2 reads both folders as decision parents. */
async function chain(f: Awaited<ReturnType<typeof createFixture>>) {
	await f.create(A, folderRef("r1"), null);
	await f.create(A, folderRef("f1"), folderRef("r1"));
	await f.create(A, folderRef("f2"), folderRef("r1"));
	await f.create(A, documentRef("d1"), folderRef("f1"));
}

test("FAULT INJECTION: unconfirmed worker rollback cannot report an enrolled refusal or replay", async () => {
	let refuse = false;
	const f = await createFixture("worker", { refuseRollback: () => refuse });
	try {
		await chain(f);
		const intent = async (resource: Ref) => ({
			resource,
			action: "delete",
			incarnationId: await f.incarnation(A, resource),
			idempotencyKey: crypto.randomUUID(),
			expectedVersion: "v1",
		});
		const folders = f.writer("folder", A, protectedStructureOperator);
		const parent = await intent(folderRef("f1"));
		refuse = true;
		expect(await outcome(folders.withManagedDelete(parent))).toMatchObject({
			ok: false,
			error: { code: "SQLITE_CLEANUP_FAILED", originalError: { name: "HierarchyCommandOutcome" } },
		});
		refuse = false;
		expect(await f.receipts(A)).toBe(0);
		expect(await outcome(folders.withManagedDelete(parent))).toMatchObject({
			ok: false,
			error: { code: "PROTECTED_WRITE_REFUSED", refusal: "hierarchy_not_leaf" },
		});

		// Commit the same intent between the preliminary read and the write. Only the
		// second transaction sees the receipt inside the write and needs to roll back.
		const documents = f.writer("document", A, protectedStructureOperator);
		const leaf = await intent(documentRef("d1"));
		let committed = false;
		const settled = f.beforeNextWrite(async () => {
			committed = (await documents.withManagedDelete(leaf)).status === "committed";
			refuse = true;
		});
		const second = await outcome(documents.withManagedDelete(leaf));
		await settled;
		refuse = false;
		expect(committed).toBe(true);
		expect(second).toMatchObject({
			ok: false,
			error: { code: "SQLITE_CLEANUP_FAILED", originalError: { name: "EnrolledStructureReplay" } },
		});
		expect((await documents.withManagedDelete(leaf)).status).toBe("replayed");
		expect(await f.receipts(A)).toBe(1);
		expect(await f.outbox(A)).toHaveLength(1);
	} finally {
		await f.close();
	}
}, 120_000);

async function moveD1(
	f: Awaited<ReturnType<typeof createFixture>>,
	actor: { readonly type: string; readonly id: string },
	destinationVersion = "v1",
) {
	return f.writer("document", A, actor).withManagedMove({
		resource: documentRef("d1"),
		action: "move",
		incarnationId: await f.incarnation(A, documentRef("d1")),
		idempotencyKey: crypto.randomUUID(),
		expectedVersion: "v1",
		postVersion: "v2",
		sourceParent: {
			id: "f1",
			incarnationId: await f.incarnation(A, folderRef("f1")),
			version: "v1",
		},
		destinationParent: {
			id: "f2",
			incarnationId: await f.incarnation(A, folderRef("f2")),
			version: destinationVersion,
		},
	});
}

for (const driver of ["bun", "libsql", "worker"] as const)
	describe(`stored-byte checks (SQLite ${driver})`, () => {
		test("legitimate values pass: an alias-named column, an excluded large attachment, an INTEGER version, Unicode, emoji and empty text", async () => {
			const f = await createFixture(driver, { unusual: true });
			try {
				await chain(f);
				// More than the worker's 2 MiB message limit, in a column `resourceColumns` leaves out.
				const attachment = "a".repeat(3 * 1024 * 1024);
				f.raw.run(
					`UPDATE folder SET "__rolebook_exact" = 'x', "__rolebook_exact_cells" = '', attachment = ?, visibility = ?, title = ?, version = 7 WHERE workspace_id = ? AND id = 'f2'`,
					[attachment, "é 😀 中", "", A],
				);
				f.raw.run(
					`UPDATE folder SET "__rolebook_exact" = '😀', visibility = '' WHERE workspace_id = ? AND id = 'f1'`,
					[A],
				);
				f.raw.run(`UPDATE document SET title = '😀 é' WHERE workspace_id = ? AND id = 'd1'`, [A]);
				const result = await moveD1(f, protectedStructureOperator, "7");
				expect(result.status).toBe("committed");
				expect(await f.link(A, documentRef("d1"))).toEqual({ parent: folderRef("f2"), height: 0 });
			} finally {
				await f.close();
			}
		}, 120_000);

		test("a membership role the driver would truncate never reaches the move proof", async () => {
			const f = await createFixture(driver);
			try {
				await chain(f);
				const gina = { type: "user", id: "gina" };
				await f.grant(A, folderRef("r1"), gina, "admin");
				f.raw.run(
					`UPDATE folder_rolebook_member SET role = 'admin' || char(0) || 'x' WHERE tenant_id = ? AND subject_id = 'gina'`,
					[A],
				);
				const moved = await outcome(moveD1(f, gina));
				expect(moved.ok).toBe(false);
				// libSQL decodes the label as `admin`; the scan compares the stored bytes instead.
				if (driver === "libsql" && !moved.ok)
					expect(moved.error).toMatchObject({
						code: "DELEGATION_UNAVAILABLE",
						reason: "evidence_incomplete",
					});
				expect(await f.receipts(A)).toBe(0);
				expect(await f.link(A, documentRef("d1"))).toEqual({ parent: folderRef("f1"), height: 0 });
			} finally {
				await f.close();
			}
		}, 120_000);

		test("a bootstrap row the driver would truncate is not the bound bootstrap", async () => {
			const f = await createFixture(driver);
			try {
				await chain(f);
				f.raw.run(
					`UPDATE tenant_admin SET incarnation = '1' || char(0) || 'x' WHERE workspace_id = ?`,
					[A],
				);
				const moved = await outcome(moveD1(f, protectedStructureOperator));
				expect(moved.ok).toBe(false);
				if (!moved.ok) expect(moved.error.code).toBe("HIERARCHY_UNAVAILABLE");
				expect(await f.receipts(A)).toBe(0);
				expect(await f.link(A, documentRef("d1"))).toEqual({ parent: folderRef("f1"), height: 0 });
			} finally {
				await f.close();
			}
		}, 120_000);
	});
