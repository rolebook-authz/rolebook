import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { sql as prismaSql } from "@prisma/client-runtime-utils";
import {
	canonicalPolicyJson,
	canonicalValueJson,
	definePolicy,
	trustedResource,
} from "@rolebook/core";
import { createSharingCore } from "@rolebook/server/core";
import { descriptorFromDrizzleTable } from "@rolebook/sharing";
import { nextResourceVersion } from "@rolebook/sharing";
import {
	createDelegatedAttemptSealer,
	generateListingCursorKey,
	type RestoreEpochAuthority,
} from "@rolebook/sharing";
import {
	type AuthorizationDecisionMetadata,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	policyDigest,
} from "@rolebook/sharing";
import {
	managedWritePolicy,
	managedWriteDecisionFixtures,
	protectedWriteDecisionFixtures,
} from "@rolebook/sharing-testkit";
import {
	bindHierarchyCommandConfiguration,
	captureHierarchyDecisionMetadata,
	enrollHierarchyTenant,
	type HierarchyAuthorizationDecisionMetadata,
	type HierarchyBatchAuthorizationDecisionMetadata,
	hierarchyCommandConfigurationGeneration,
	hierarchyTypeGraph,
} from "@rolebook/sharing/internal/transaction-runtime";
import { sql as drizzleSql } from "drizzle-orm";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
	delegatedJournalScenarios,
	journalScope,
} from "../../sharing/tests/delegated-journal-scenarios.js";
import { service as grantService } from "../../sharing/tests/delegation-store-scenarios.js";
import { SQLITE_CLOCK_MS, sealSqliteAuthorization } from "../src/authorization-clock.js";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { assertProtectedExecutorDatabase } from "../src/executor-capability.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createSqliteHierarchyControl,
	sqliteHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { hierarchyControlTables, sqliteHierarchySession } from "../src/hierarchy-store.js";
import {
	applyAccessChangeDeliveryMigrations,
	applyResourceSharingMigrations,
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	createSqliteProtectedWriteAdapter,
	createSqliteProtectedWriteReceipts,
	createSqliteProtectedWriteOutbox,
	createResourceSharingMigrations,
	sharingTables,
} from "../src/index.js";
import type { MutationReceipt, ProtectedUpdateGuard } from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { createMutationJournal, protectedIntentDigest } from "../src/mutation-journal.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";
import { exactSqliteCellSql } from "../src/protected-snapshot.js";
import { withImmediateRetry } from "../src/sql.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { portWorkerHost } from "./bun-query-support.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { testDoubleEnrollmentPolicy } from "./policy-identity-test-double.js";

function present<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing validated batch component");
	return value;
}

describe.each(["bun", "libsql", "worker"] as const)("protected %s", (driver) => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-protected-sqlite-"));
	const path = join(directory, "test.sqlite");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
	// A second executor on its own connection; the path form sets synchronous=FULL.
	const secondBun = createBunSqliteExecutor(path);
	/** Loses the acknowledgement of the next protected WRITE COMMIT (the journal-recording one). */
	let loseCommitAcknowledgement = false;
	/** F1: loses the acknowledgement of the next PRELIMINARY read COMMIT (route probe, no journal). */
	let losePreliminaryAcknowledgement = false;
	let preliminaryCommits = 0;
	let journalStatements = 0;
	/**
	 * F1 phase-aware COMMIT seam (one per driver connection): per transaction, whether it recorded
	 * the receipt journal (the protected WRITE) or ran the read-only route probe (the preliminary
	 * read). `commit()` returns whether THIS commit's acknowledgement is to be lost.
	 */
	const commitPhase = () => {
		let journalWritten = false;
		let routeProbed = false;
		return {
			begin() {
				journalWritten = false;
				routeProbed = false;
			},
			statement(sql: string) {
				if (/_receipt_v1|_delegated_outcome_v1/.test(sql)) journalStatements++;
				if (sql.startsWith("INSERT INTO") && sql.includes("_receipt_v1")) journalWritten = true;
				if (sql.includes("AS enrolled")) routeProbed = true;
			},
			commit(): boolean {
				const write = journalWritten;
				const preliminary = routeProbed && !journalWritten;
				journalWritten = false;
				routeProbed = false;
				if (preliminary) preliminaryCommits += 1;
				if (loseCommitAcknowledgement && write) {
					loseCommitAcknowledgement = false;
					return true;
				}
				if (losePreliminaryAcknowledgement && preliminary) {
					losePreliminaryAcknowledgement = false;
					return true;
				}
				return false;
			},
		};
	};
	const bunPhase = commitPhase();
	const bunExecutor = createBunSqliteExecutor(() =>
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		retainedHandleForFaultInjection(db, {
			prepare(sql: string) {
				const statement = db.prepare(sql);
				if (sql.startsWith("BEGIN")) bunPhase.begin();
				else if (sql !== "COMMIT") bunPhase.statement(sql);
				if (sql === "COMMIT" && bunPhase.commit()) {
					return {
						get columnNames() {
							return statement.columnNames;
						},
						all(...values) {
							return statement.all(...values);
						},
						run(...values) {
							statement.run(...values);
							throw new Error("Lost COMMIT acknowledgement");
						},
						finalize() {
							statement.finalize();
						},
					};
				}
				return statement;
			},
		}),
	);
	const client = createClient({ url: `file:${path}` });
	let injectDeleteTempTrigger = false;
	let injectDeleteTempShadow = false;
	/**
	 * r16 (libSQL): a TEMP trigger to install ONCE on the next actual protected WRITE transaction's
	 * own connection (never on a preliminary deferred read), and how many times one was installed.
	 */
	let writeTempTrigger: string | undefined;
	let writeTempTriggerInstalls = 0;
	const wrappedClient = new Proxy(client, {
		get(target, key) {
			if (key === "transaction")
				return async (...args: Parameters<typeof client.transaction>) => {
					const tx = await target.transaction(...args);
					if ((args as unknown[])[0] === "write" && writeTempTrigger !== undefined) {
						const sql = writeTempTrigger;
						writeTempTrigger = undefined;
						await tx.execute(sql);
						writeTempTriggerInstalls += 1;
					}
					const phase = commitPhase();
					if (injectDeleteTempShadow)
						await tx.execute(`CREATE TEMP TABLE ${tables.member}(shadow TEXT)`);
					if (injectDeleteTempTrigger)
						await tx.execute(
							`CREATE TEMP TRIGGER delete_temp_effect AFTER DELETE ON main.${tables.member} BEGIN UPDATE identity_projection SET revision=revision+1; END`,
						);
					return new Proxy(tx, {
						get(transaction, property) {
							if (property === "commit")
								return async () => {
									await transaction.commit();
									if (phase.commit()) throw new Error("Lost COMMIT acknowledgement");
								};
							if (property === "execute")
								return (statement: { sql?: string } | string) => {
									const text = typeof statement === "string" ? statement : statement?.sql;
									if (typeof text === "string") phase.statement(text);
									return transaction.execute(statement as never);
								};
							const item = Reflect.get(transaction, property);
							return typeof item === "function" ? item.bind(transaction) : item;
						},
					});
				};
			const item = Reflect.get(target, key);
			return typeof item === "function" ? item.bind(target) : item;
		},
	});
	// The worker executor runs every statement on real worker threads. One connection keeps the
	// suite's TEMP objects and connection PRAGMAs on the connection its protected runs use, as the
	// single bun:sqlite connection does.
	const workerPhase = commitPhase();
	const workerBase = portWorkerHost(() => workerPhase.commit());
	const workerExecutor = createBunSqliteQueryExecutorWithHost(
		{ filename: path, maxConnections: 1 },
		(filename, events) => {
			const handle = workerBase(filename, events);
			return {
				...handle,
				post: (message) => {
					// Observed BEFORE the port host decides on a COMMIT's acknowledgement.
					let request: { op?: string; sql?: string } = {};
					try {
						request = JSON.parse(String(message)) as typeof request;
					} catch {
						request = {};
					}
					if (request.op === "begin") workerPhase.begin();
					else if (request.op === "tx-query" && typeof request.sql === "string")
						workerPhase.statement(request.sql);
					handle.post(message);
				},
			};
		},
	);
	// The executor owns the wrapped client; the wrapper only injects faults into its transactions.
	const libsqlExecutor = createLibsqlExecutor(() => wrappedClient);
	const libsqlOther =
		driver === "libsql"
			? createLibsqlExecutor(() => createClient({ url: `file:${path}` }))
			: undefined;
	const executor =
		driver === "bun" ? bunExecutor : driver === "worker" ? workerExecutor : libsqlExecutor;
	const other = libsqlOther ?? secondBun;
	const actor = { type: "user", id: "actor" };
	const owner = { type: "user", id: "owner" };
	const scope = { tenantId: "tenant", actor };
	let onLeaseAdmission: (() => Promise<void>) | undefined;
	const source: RestoreEpochAuthority = {
		async admitLease({ authority }) {
			await onLeaseAdmission?.();
			return {
				authority,
				epochSequence: "2",
				generation: "1",
				restoreEpoch: "test",
				observedAtMs: 0,
				expiresAtMs: 253402300799999,
			};
		},
	};
	const delegatedAttempts = {
		source,
		now: Date.now,
		key: generateListingCursorKey(),
		application: "tests",
		authoritySet: "sharing",
	};
	const descriptor = {
		delegation: { tablePrefix: "delegated" },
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
				enabled: row.enabled === 1,
				score: row.score,
				note: row.note,
			}),
	};
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	let delayEligibility = false;
	const fence = createSqlitePolicyFence();
	let deletionSealHook: ((tx: ParameterizedSqliteExecutor) => Promise<void>) | undefined;
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: fence,
		lockEligibleSubjects: async (input) => {
			if (delayEligibility) await Bun.sleep(100);
			return projection.lockEligibleSubjects(input);
		},
		async revalidateAuthorizationFacts(input) {
			await deletionSealHook?.(input.executor);
			return projection.revalidateAuthorizationFacts(input);
		},
	});
	const store = createSqlitePolicyStore({ executor });
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createSqliteProtectedWriteAdapter>;
	const managedDescriptor = {
		target: {
			schema: "main",
			table: "document",
			userColumns: [
				"tenant_id",
				"id",
				"version",
				"title",
				"visibility",
				"enabled",
				"score",
				"note",
				"rolebook_sharing_revision",
			],
		},
		fields: [
			{ field: "title", column: "title", codec: "text" },
			{ field: "visibility", column: "visibility", codec: "text" },
			{ field: "enabled", column: "enabled", codec: "boolean" },
			{ field: "score", column: "score", codec: "safe-integer" },
			{ field: "note", column: "note", codec: "text", nullable: true },
		],
	} as const;
	const tables = sharingTables(descriptor);
	function buildSharing(
		adapter: ReturnType<typeof createSqliteSharingAdapter>,
		store: ReturnType<typeof createSqlitePolicyStore>,
	) {
		return createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy({
					...managedWritePolicy,
					roles: {
						...managedWritePolicy.roles,
						text_gate: {
							scope: "document",
							rules: [
								{
									effect: "allow",
									permission: "document:update",
									where: { fact: "resource.title", operator: "equals", value: "before" },
								},
							],
						},
						boolean_editor: {
							scope: "document",
							rules: [
								{
									effect: "allow",
									permission: "document:update",
									where: { fact: "resource.enabled", operator: "equals", value: true },
								},
							],
						},
						integer_editor: {
							scope: "document",
							rules: [
								{
									effect: "allow",
									permission: "document:update",
									where: { fact: "resource.score", operator: "equals", value: 5 },
								},
							],
						},
						owner: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
					},
				} as never),
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { editor: "editor", blocked: "blocked", title_editor: "title_editor" },
						actions: { update: "document:update", delete: "document:update" },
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
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
	}

	beforeAll(async () => {
		for (const connection of [executor, other]) {
			await connection.query("PRAGMA foreign_keys=ON");
			await connection.query("PRAGMA synchronous=FULL");
			await connection.query("PRAGMA busy_timeout=0");
		}
		await executor.query(
			"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', enabled INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0, note TEXT, PRIMARY KEY(tenant_id,id))",
		);
		await executor.query(
			"CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL, eligible INTEGER NOT NULL, revision INTEGER NOT NULL, assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY(tenant_id,subject_type,id))",
		);
		for (const subject of [actor, owner])
			await executor.query(
				"INSERT INTO identity_projection VALUES ('tenant','user',?,1,1,'[]','[]','{}',NULL)",
				[subject.id],
			);
		await applyResourceSharingMigrations(executor, descriptor);
		await applyPolicyStoreMigrations(executor);
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		sharing = await buildSharing(adapter, store);
		authority = createSqliteProtectedWriteAdapter({
			delegatedWriteAuthority: { service: grantService, resolveAnchor: async () => undefined },
			delegatedAttempts,
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
	});
	afterAll(async () => {
		await workerExecutor.close();
		await libsqlOther?.close();
		await libsqlExecutor.close();
		await secondBun.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const protectedJournal = createMutationJournal("protected");
	delegatedJournalScenarios(
		(work) =>
			withImmediateRetry(executor, async (tx) => {
				const store = adapter.delegation;
				if (!store) throw new Error("Missing delegation store");
				const outcomes = await store.outcomeSession(tx);
				const grants = await store.grantSession(tx);
				if (!grants.decisionEvents) throw new Error("Missing audit session");
				const decisions = grants.decisionEvents;
				return work({
					grants,
					corruptProtected: async (identity) => {
						await tx.query(
							"UPDATE protected_receipt_v1 SET metadata='{}' WHERE scope_id=? AND idempotency_key=?",
							[identity.tenantId, identity.idempotencyKey],
						);
					},
					async journalCounts() {
						const row = (
							await tx.query(
								`SELECT (SELECT COUNT(*) FROM delegated_decision_event_v1) AS decisions,
								(SELECT COUNT(*) FROM delegated_delegation_audit_v1) AS audit,
								(SELECT COUNT(*) FROM protected_outbox_v1) AS outbox`,
							)
						).rows[0];
						if (!row) throw new Error("Missing journal counts");
						return {
							decisions: Number(row.decisions),
							audit: Number(row.audit),
							outbox: Number(row.outbox),
						};
					},
					decisions,
					session: {
						...outcomes,
						readProtectedSlot: (identity) =>
							protectedJournal.readProtectedSlot(tx, journalScope(identity)),
					},
					record: (identity, receipt, binding) =>
						protectedJournal.record(
							tx,
							{
								...journalScope(identity),
								payloadDigest: binding?.intentDigest.slice(7) ?? "a".repeat(64),
							},
							{
								...receipt,
								events: [
									{
										eventId: receipt.receiptId,
										kind: "protected.update.committed",
										payload: receipt.result,
									},
								],
								...(binding && { binding }),
							},
						),
				});
			}),
		{
			...scope,
			authorityEpoch: "test",
			attempts: {
				...delegatedAttempts,
				authority: {
					application: delegatedAttempts.application,
					environment: "test",
					tenant: scope.tenantId,
					authoritySet: delegatedAttempts.authoritySet,
				},
			},
			async readDecisions() {
				const store = adapter.delegation;
				if (!store) throw new Error("Missing delegation store");
				return store.decisionEvents.read({ tenantId: scope.tenantId, limit: 200 });
			},
			resolve: (token) => authority.forScope(scope).resolveOutcome(token),
		},
	);
	test("recovery rejects a foreign authority or stale epoch sequence before either journal", async () => {
		const writer = authority.forScope(scope);
		const authorityScope = {
			application: delegatedAttempts.application,
			environment: "test",
			tenant: scope.tenantId,
			authoritySet: delegatedAttempts.authoritySet,
		};
		const before = journalStatements;
		for (const [origin, sequence] of [
			[{ ...authorityScope, application: "other" }, "2"],
			[{ ...authorityScope, environment: "other" }, "2"],
			[{ ...authorityScope, tenant: "other" }, "2"],
			[{ ...authorityScope, authoritySet: "other" }, "2"],
			[authorityScope, "1"],
		] as const) {
			const sealer = createDelegatedAttemptSealer({
				...delegatedAttempts,
				authority: origin,
				source: {
					async admitLease(input) {
						const lease = await source.admitLease(input);
						return lease && { ...lease, epochSequence: sequence };
					},
				},
			});
			const intent = {
				resource: { type: "document", id: "resource" },
				action: "update",
				incarnationId: "incarnation",
				idempotencyKey: crypto.randomUUID(),
				postVersion: "2",
				payload: {},
			};
			const token = await sealer.issue(
				{
					...scope,
					tenantId: origin.tenant,
					representedSubject: owner,
					idempotencyKey: intent.idempotencyKey,
					profile: "protected.update",
				},
				intent,
			);
			if (!token) throw new Error("Expected an issued attempt");
			expect(await writer.resolveOutcome(token)).toEqual({ status: "unavailable" });
			await expect(
				writer.withAuthorizedTransaction(
					intent,
					{
						attemptHandle: token,
						dispatch: {
							mode: "delegated",
							actor,
							representedSubject: owner,
							grantId: "missing",
							audience: "aud",
						},
					},
					update,
				),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
			expect(journalStatements).toBe(before);
		}
	});

	test("sealed recovery runs route admission and reads both journals in its own transaction", async () => {
		const sealer = createDelegatedAttemptSealer({
			...delegatedAttempts,
			authority: {
				application: "tests",
				environment: "test",
				tenant: scope.tenantId,
				authoritySet: "sharing",
			},
		});
		const intent = {
			resource: { type: "document", id: "resource" },
			action: "update",
			incarnationId: "incarnation",
			idempotencyKey: crypto.randomUUID(),
			postVersion: "2",
			payload: {},
		};
		const token = await sealer.issue(
			{
				...scope,
				representedSubject: owner,
				idempotencyKey: intent.idempotencyKey,
				profile: "protected.update",
			},
			intent,
		);
		if (!token) throw new Error("Expected an issued attempt");
		const writer = authority.forScope(scope);
		const retry = () =>
			writer.withAuthorizedTransaction(
				intent,
				{
					attemptHandle: token,
					dispatch: {
						mode: "delegated",
						actor,
						representedSubject: owner,
						grantId: "missing",
						audience: "aud",
					},
				},
				update,
			);
		await executor.query("PRAGMA busy_timeout=10");
		try {
			expect(await writer.resolveOutcome(token)).toEqual({ status: "unavailable" });
		} finally {
			await executor.query("PRAGMA busy_timeout=0");
		}
		const timed = createSqliteProtectedWriteAdapter({
			delegatedAttempts,
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			maxLifetimeMs: 30,
		}).forScope(scope);
		delayEligibility = true;
		try {
			expect(await timed.resolveOutcome(token)).toEqual({ status: "unavailable" });
		} finally {
			delayEligibility = false;
		}
		const before = journalStatements;
		expect(
			await writer.resolveOutcomeForIntent(token, { ...intent, postVersion: "other" }),
		).toEqual({ status: "conflict" });
		expect(await writer.resolveOutcomeForIntent(token, intent)).toEqual({ status: "void" });
		expect(journalStatements).toBeGreaterThan(before);
		expect(await writer.resolveOutcome(token)).toEqual({ status: "void" });
		await expect(retry()).rejects.toMatchObject({ code: "OUTCOME_VOID" });
		const control = hierarchyControlTables();
		// A separate connection publishes the enrollment mark while the retry is admitting its lease.
		onLeaseAdmission = async () => {
			await executor.query(
				`INSERT INTO ${control.barrier} (tenant_id,revision,enrollment_lifecycle) VALUES (?,1,1) ON CONFLICT(tenant_id) DO UPDATE SET enrollment_lifecycle=1`,
				[scope.tenantId],
			);
		};
		try {
			const previous = journalStatements;
			await expect(retry()).rejects.toMatchObject({ code: "UNAVAILABLE" });
			expect(journalStatements).toBe(previous);
		} finally {
			onLeaseAdmission = undefined;
			await executor.query(
				`UPDATE ${control.barrier} SET enrollment_lifecycle=NULL WHERE tenant_id=?`,
				[scope.tenantId],
			);
		}
		const digest = `sha256:${"a".repeat(64)}`;
		await executor.query(
			`INSERT INTO ${control.groupGraph} (tenant_id,profile_id,team_type,state,lifecycle_generation,lock_token,structural_allocator,bootstrap_descriptor,bootstrap_type,bootstrap_id,bootstrap_incarnation,policy_store_id,control_binding_id,normal_binding_id,control_configuration,identity_stability)
 VALUES(?,?,'team','quarantined','1','1','0',?,'admin','root','inc','store','control','normal',?,'ids_never_reused')`,
			[scope.tenantId, control.profileId, digest, digest],
		);
		try {
			const previous = journalStatements;
			await expect(retry()).rejects.toMatchObject({ code: "UNAVAILABLE" });
			expect(journalStatements).toBe(previous);
		} finally {
			await executor.query(`DELETE FROM ${control.groupGraph} WHERE tenant_id=?`, [scope.tenantId]);
		}
		expect(await writer.resolveOutcome(token)).toEqual({ status: "void" });
		expect(await authority.forScope({ ...scope, actor: owner }).resolveOutcome(token)).toEqual({
			status: "unavailable",
		});
	});
	async function fixture(roles: readonly string[] = ["editor"], wrongScope = false) {
		const id = crypto.randomUUID();
		await executor.query(
			"INSERT INTO document(tenant_id,id,version,title) VALUES ('tenant',?,'1','before')",
			[id],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		const incarnationId = String(
			(await executor.query(`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`, [id]))
				.rows[0]?.incarnation_id,
		);
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, eligible=1, assignments=?, groups='[]', attributes='{}', expires_at=NULL WHERE id='actor'",
			[
				JSON.stringify(
					roles.map((role) => ({
						subject: actor,
						role,
						scope: {
							resource: { type: "document", id: wrongScope ? "other" : id },
							appliesTo: "self",
						},
					})),
				),
			],
		);
		return {
			resource: { type: "document" as const, id },
			action: "update",
			incarnationId,
			idempotencyKey: crypto.randomUUID(),
			payload: { title: "after" },
			postVersion: "2",
		};
	}
	for (const orm of ["Drizzle", "Prisma"]) {
		const compiledUpdate = async (guard: ProtectedUpdateGuard, postVersion: string) => {
			const values = [
				postVersion,
				scope.tenantId,
				guard.resource.ref.id,
				guard.resourceVersion,
			] as const;
			const stmt = prismaSql`UPDATE document SET title='after', version=${values[0]} WHERE tenant_id=${values[1]} AND id=${values[2]} AND version=${values[3]}`;
			const compiled =
				orm === "Prisma"
					? { sql: stmt.sql, params: stmt.values }
					: new SQLiteSyncDialect().sqlToQuery(
							drizzleSql`UPDATE document SET title='after', version=${values[0]} WHERE tenant_id=${values[1]} AND id=${values[2]} AND version=${values[3]}`,
						);
			return (await guard.executor.query(compiled.sql, compiled.params as string[])).rowCount;
		};
		test(`${orm} compiled document update commits the exact token and rolls back when authority expires at seal`, async () => {
			for (const expire of [false, true]) {
				const intent = { ...(await fixture()), postVersion: nextResourceVersion() };
				const expiry = expire ? Date.now() + 1_000 : 0;
				if (expire)
					await executor.query("UPDATE identity_projection SET expires_at=? WHERE id='actor'", [
						expiry,
					]);
				let affected = 0;
				const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					affected = await compiledUpdate(guard, intent.postVersion);
					if (expire) await Bun.sleep(Math.max(1, expiry - Date.now() + 50));
					return { version: intent.postVersion };
				});
				if (expire) {
					await expect(work).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
					await unchanged(intent);
				} else expect((await work).status).toBe("committed");
				expect(affected).toBe(1);
			}
		});
		test(`${orm} writer racing identity revocation cannot write under the revoked grant`, async () => {
			const intent = { ...(await fixture()), postVersion: nextResourceVersion() };
			let entered = false;
			const attempt = () =>
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					entered = true;
					await compiledUpdate(guard, intent.postVersion);
					return {};
				});
			await other.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query(
					"UPDATE identity_projection SET eligible=0,revision=revision+1 WHERE id='actor'",
				);
				await expect(attempt()).rejects.toThrow();
			});
			await expect(attempt()).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
			expect(entered).toBe(false);
			await unchanged(intent);
		});
	}
	async function update(guard: ProtectedUpdateGuard) {
		await guard.executor.query("UPDATE document SET title=?,version='2' WHERE id=?", [
			(guard.payload as { title: string }).title,
			guard.resource.ref.id,
		]);
		return { version: "2" };
	}
	async function unchanged(intent: Awaited<ReturnType<typeof fixture>>) {
		expect(
			(await executor.query("SELECT title,version FROM document WHERE id=?", [intent.resource.id]))
				.rows[0],
		).toEqual({ title: "before", version: "1" });
		expect(await authority.forScope(scope).lookupReceipt(intent)).toBeUndefined();
	}
	for (const sample of protectedWriteDecisionFixtures)
		test(`66 ${sample.id}: SQLite canonical raw-write parity`, async () => {
			const intent = await fixture(sample.roles, sample.scopeId === "document-b");
			let calls = 0;
			const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				return update(guard);
			});
			if (sample.allowed) {
				expect((await work).status).toBe("committed");
				expect(calls).toBe(1);
			} else {
				await expect(work).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
				expect(calls).toBe(0);
				await unchanged(intent);
			}
		});
	test("SQLite durable replay and intent conflict do not duplicate business effects", async () => {
		const intent = await fixture();
		let calls = 0;
		const callback = async (guard: ProtectedUpdateGuard) => {
			calls++;
			return update(guard);
		};
		const first = await authority.forScope(scope).withAuthorizedTransaction(intent, callback);
		expect(await authority.forScope(scope).withAuthorizedTransaction(intent, callback)).toEqual({
			status: "replayed",
			receipt: first.receipt,
		});
		expect(calls).toBe(1);
		await expect(
			authority.forScope(scope).lookupReceipt({ ...intent, payload: { title: "different" } }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});
	test("SQLite independent writer is busy while protected authority holds BEGIN IMMEDIATE", async () => {
		const intent = await fixture();
		let busy = false;
		await authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			try {
				await other.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query(
						"UPDATE identity_projection SET eligible=0,revision=revision+1 WHERE id='actor'",
					);
				});
			} catch (error) {
				busy = String(error).toLowerCase().includes("locked");
			}
			expect(busy).toBe(true);
			return update(guard);
		});
		await other.query(
			"UPDATE identity_projection SET eligible=0,revision=revision+1 WHERE id='actor'",
		);
		await expect(
			authority
				.forScope(scope)
				.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: crypto.randomUUID(), postVersion: "3" },
					update,
				),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
	});
	test("SQLite callback error and postcondition failure roll back business and journal", async () => {
		for (const kind of ["throw", "version", "authority"]) {
			const intent = await fixture();
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					if (kind === "throw") throw new Error("abort");
					if (kind === "version")
						await guard.executor.query("UPDATE document SET version='1' WHERE id=?", [
							intent.resource.id,
						]);
					if (kind === "authority")
						await guard.executor.query(
							"UPDATE identity_projection SET revision=revision+1 WHERE id='actor'",
						);
					return {};
				}),
			).rejects.toBeDefined();
			await unchanged(intent);
		}
	});
	test("SQLite outbox delivers committed event once per fenced lease", async () => {
		const intent = await fixture();
		const result = await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: "protected",
			environmentId: "test",
		});
		const claims = await worker.claim({ limit: 100, leaseMs: 1000 });
		const claim = claims.find((row) => row.eventId === result.receipt.receiptId);
		expect(claim).toBeDefined();
		if (!claim) throw new Error("Missing event");
		expect(await worker.acknowledge({ ...claim.deliveryToken, environmentId: "other" })).toBe(
			false,
		);
		expect(await worker.acknowledge(claim.deliveryToken)).toBe(true);
		expect(await worker.acknowledge(claim.deliveryToken)).toBe(false);
	});

	test("explicit Drizzle mapping keeps an added column out of snapshots and managed patches", async () => {
		await executor.query("ALTER TABLE document ADD COLUMN private_info text");
		try {
			const table = sqliteTable("document", {
				tenant: text("tenant_id"),
				id: text(),
				version: text(),
				title: text(),
				visibility: text(),
				enabled: integer(),
				score: integer(),
				note: text(),
				revision: integer("rolebook_sharing_revision"),
				secret: text("private_info"),
			});
			const mapped = descriptorFromDrizzleTable(table, {
				dialect: "sqlite",
				resourceType: "document",
				sharingTablePrefix: "document",
				tenantColumn: "tenant",
				idColumn: "id",
				resourceVersionColumn: "version",
				attributes: { title: "title" },
				fields: [{ field: "title", column: "title", codec: "text" }],
			});
			const scoped = createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "test",
				journalPrefix: "protected",
				managed: present(mapped.managed),
			}).forScope(scope);
			const intent = {
				...(await fixture(["editor"])),
				expectedVersion: "1",
				postVersion: nextResourceVersion(),
				patch: { title: "after" },
			};
			const row = (await executor.query("SELECT * FROM document WHERE id=?", [intent.resource.id]))
				.rows[0];
			expect(mapped.resourceFromRow(present(row)).attributes).toEqual({ title: "before" });
			expect(() =>
				scoped.withManagedUpdate({ ...intent, patch: { private_info: "leak" } }),
			).toThrow("Unknown managed field");
			expect((await scoped.withManagedUpdate(intent)).status).toBe("committed");
			await executor.query(
				"CREATE TRIGGER orm_drift BEFORE UPDATE ON document BEGIN SELECT 1; END",
			);
			await expect(
				scoped.withManagedUpdate({
					...intent,
					idempotencyKey: crypto.randomUUID(),
					expectedVersion: intent.postVersion,
					postVersion: nextResourceVersion(),
					patch: { title: "refused" },
				}),
			).rejects.toThrow("Managed target requires");
			expect(
				(
					await executor.query("SELECT title,version FROM document WHERE id=?", [
						intent.resource.id,
					])
				).rows[0],
			).toEqual({ title: "after", version: intent.postVersion });
		} finally {
			await executor.query("DROP TRIGGER IF EXISTS orm_drift");
			await executor.query("ALTER TABLE document DROP COLUMN private_info");
		}
	});
	for (const sample of managedWriteDecisionFixtures)
		test(`66 ${sample.id}: SQLite managed field and post-state parity`, async () => {
			const intent = await fixture(sample.roles);
			await executor.query("UPDATE document SET title=?,visibility=? WHERE id=?", [
				sample.before.title,
				sample.before.visibility,
				intent.resource.id,
			]);
			const input = { ...intent, expectedVersion: "1", patch: sample.patch };
			const work = authority.forScope(scope).withManagedUpdate(input);
			if (sample.allowed) {
				expect((await work).status).toBe("committed");
				expect(
					(await executor.query("SELECT version FROM document WHERE id=?", [intent.resource.id]))
						.rows[0]?.version,
				).toBe("2");
			} else {
				await expect(work).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
				expect(
					(
						await executor.query("SELECT title,visibility,version FROM document WHERE id=?", [
							intent.resource.id,
						])
					).rows[0],
				).toEqual({ ...sample.before, version: "1" });
				expect(await authority.forScope(scope).lookupManagedReceipt(input)).toBeUndefined();
			}
		});
	test("SQLite managed scalar codecs, null and no-op version advance are exact", async () => {
		const intent = await fixture();
		const input = {
			...intent,
			expectedVersion: "1",
			patch: { title: "before", enabled: true, score: Number.MAX_SAFE_INTEGER, note: null },
		};
		const result = await authority.forScope(scope).withManagedUpdate(input);
		expect(
			(
				await executor.query("SELECT title,enabled,score,note,version FROM document WHERE id=?", [
					intent.resource.id,
				])
			).rows[0],
		).toEqual({
			title: "before",
			enabled: 1,
			score: Number.MAX_SAFE_INTEGER,
			note: null,
			version: "2",
		});
		expect(await authority.forScope(scope).withManagedUpdate(input)).toEqual({
			status: "replayed",
			receipt: result.receipt,
		});
		expect(await authority.forScope(scope).lookupManagedReceipt(input)).toEqual(result.receipt);
	});
	test("SQLite managed rejects undeclared fields, unsafe values and stale versions", async () => {
		const intent = await fixture();
		for (const patch of [
			{ missing: "x" },
			{ title: 1 },
			{ score: 1.5 },
			{ score: Number.MAX_SAFE_INTEGER + 1 },
			{ enabled: 1 },
			{ title: null },
			{},
		])
			await expect(
				Promise.resolve().then(() =>
					authority.forScope(scope).withManagedUpdate({ ...intent, expectedVersion: "1", patch }),
				),
			).rejects.toBeDefined();
		await expect(
			authority
				.forScope(scope)
				.withManagedUpdate({ ...intent, expectedVersion: "stale", patch: { title: "after" } }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		await unchanged(intent);
	});
	test("SQLite managed rejects user triggers before mutation", async () => {
		const intent = await fixture();
		await executor.query(
			"CREATE TRIGGER unexpected AFTER UPDATE ON document BEGIN UPDATE document SET note='changed' WHERE id=NEW.id; END",
		);
		try {
			await expect(
				authority
					.forScope(scope)
					.withManagedUpdate({ ...intent, expectedVersion: "1", patch: { title: "after" } }),
			).rejects.toThrow("exact first-party key guard");
			await unchanged(intent);
		} finally {
			await executor.query("DROP TRIGGER unexpected");
		}
	});

	test("SQLite managed rejects corrupt unpatched mapped storage before policy projection", async () => {
		for (const [column, value] of [
			["enabled", 2],
			["score", 1.5],
			["title", null],
		] as const) {
			const intent = await fixture();
			if (column === "title") continue;
			await executor.query(`UPDATE document SET ${column}=? WHERE id=?`, [
				value,
				intent.resource.id,
			]);
			await expect(
				authority
					.forScope(scope)
					.withManagedUpdate({ ...intent, expectedVersion: "1", patch: { visibility: "public" } }),
			).rejects.toThrow("codec");
			expect(
				(await executor.query("SELECT version FROM document WHERE id=?", [intent.resource.id]))
					.rows[0]?.version,
			).toBe("1");
		}
	});
	test("SQLite managed rejects TEMP triggers and tampered first-party guard before mutation", async () => {
		const intent = await fixture();
		const sneaky =
			"CREATE TEMP TRIGGER sneaky AFTER UPDATE ON main.document BEGIN UPDATE identity_projection SET eligible=0; END";
		await executor.query(sneaky);
		// libSQL runs each write transaction on its own connection: the TEMP trigger must be on THAT
		// connection (installed once, on the protected write only) for the rejection to be real.
		writeTempTriggerInstalls = 0;
		if (driver === "libsql") writeTempTrigger = sneaky;
		try {
			await expect(
				authority
					.forScope(scope)
					.withManagedUpdate({ ...intent, expectedVersion: "1", patch: { title: "after" } }),
			).rejects.toThrow("temporary");
			if (driver === "libsql") expect(writeTempTriggerInstalls).toBe(1);
			await unchanged(intent);
		} finally {
			writeTempTrigger = undefined;
			await executor.query("DROP TRIGGER IF EXISTS temp.sneaky");
		}
		const guard = (
			await executor.query(
				"SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='document'",
			)
		).rows[0];
		if (!guard || typeof guard.name !== "string" || typeof guard.sql !== "string")
			throw new Error("Missing key guard");
		await executor.query(`DROP TRIGGER "${guard.name}"`);
		await executor.query(
			`CREATE TRIGGER "${guard.name}" BEFORE UPDATE ON document BEGIN SELECT 1; END`,
		);
		try {
			await expect(
				authority
					.forScope(scope)
					.withManagedUpdate({ ...intent, expectedVersion: "1", patch: { title: "after" } }),
			).rejects.toThrow("exact first-party");
			await unchanged(intent);
		} finally {
			await executor.query(`DROP TRIGGER "${guard.name}"`);
			await executor.query(guard.sql);
		}
	});
	test("SQLite managed replay survives schema drift while changed mapping conflicts first", async () => {
		const intent = await fixture();
		const input = { ...intent, expectedVersion: "1", patch: { title: "after" } };
		const committed = await authority.forScope(scope).withManagedUpdate(input);
		await executor.query(
			"CREATE TRIGGER schema_drift AFTER UPDATE ON document BEGIN SELECT 1; END",
		);
		try {
			expect(await authority.forScope(scope).withManagedUpdate(input)).toEqual({
				status: "replayed",
				receipt: committed.receipt,
			});
			const changed = createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "test",
				journalPrefix: "protected",
				managed: {
					...managedDescriptor,
					target: {
						...managedDescriptor.target,
						userColumns: [...managedDescriptor.target.userColumns].reverse(),
					},
				},
			});
			await expect(changed.forScope(scope).withManagedUpdate(input)).rejects.toMatchObject({
				code: "IDEMPOTENCY_CONFLICT",
			});
			const fresh = await fixture();
			await expect(
				changed
					.forScope(scope)
					.withManagedUpdate({ ...fresh, expectedVersion: "1", patch: { title: "after" } }),
			).rejects.toThrow();
		} finally {
			await executor.query("DROP TRIGGER schema_drift");
		}
	});
	test("SQLite managed refuses hidden properties and accessors without evaluating them", async () => {
		const intent = await fixture();
		let calls = 0;
		for (const patch of [
			Object.defineProperty({}, "title", {
				get() {
					calls++;
					return "after";
				},
				enumerable: true,
			}),
			Object.defineProperty({ title: "after" }, "hidden", { value: 1 }),
			{ title: "after", [Symbol("hidden")]: 1 },
		]) {
			expect(() =>
				authority.forScope(scope).withManagedUpdate({ ...intent, expectedVersion: "1", patch }),
			).toThrow();
		}
		expect(calls).toBe(0);
		await unchanged(intent);
	});
	test("SQLite rejects attached databases and unbounded busy timeout", async () => {
		const intent = await fixture();
		await executor.query("ATTACH DATABASE ':memory:' AS extra");
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, update),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
		} finally {
			if (driver !== "libsql") await executor.query("DETACH DATABASE extra");
			else
				expect(
					(await executor.query("PRAGMA database_list")).rows.some((row) => row.name === "extra"),
				).toBe(false);
		}
		await executor.query("PRAGMA busy_timeout=10");
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, update),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
		} finally {
			await executor.query("PRAGMA busy_timeout=0");
		}
		await unchanged(intent);
	});
	test("SQLite protected fingerprints retain bytes after an embedded NUL", async () => {
		const intent = await fixture();
		await executor.query(
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'user','nonprojected','editor',0,'user',?)`,
			[intent.resource.id, "prefix\0before"],
		);
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				await update(guard);
				await guard.executor.query(
					`UPDATE ${tables.member} SET created_by_id=? WHERE resource_id=? AND subject_id='nonprojected'`,
					["prefix\0after", intent.resource.id],
				);
				return {};
			}),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		await unchanged(intent);
	});
	test("SQLite exact local identity expiry and callback deadline roll back", async () => {
		let intent = await fixture();
		await executor.query("UPDATE identity_projection SET expires_at=0 WHERE id='actor'");
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, update),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		await unchanged(intent);
		intent = await fixture();
		await executor.query("UPDATE identity_projection SET expires_at=1.5 WHERE id='actor'");
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, update),
		).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
		await unchanged(intent);
		intent = await fixture();
		const bounded = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			// Long enough that setup cannot use it up before the callback; the callback then waits for
			// the deadline itself instead of sleeping past a guess of it.
			maxLifetimeMs: 2_000,
		});
		let late: ProtectedUpdateGuard | undefined;
		await expect(
			bounded.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				late = guard;
				await update(guard);
				await new Promise((resolve) => {
					if (guard.signal.aborted) resolve(undefined);
					else guard.signal.addEventListener("abort", () => resolve(undefined));
				});
				return {};
			}),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_TIMEOUT" });
		expect(late?.signal.aborted).toBe(true);
		if (!late) throw new Error("Missing callback");
		await expect(late.executor.query("SELECT 1")).rejects.toThrow("detached");
		await unchanged(intent);
	});
	test("SQLite caught query and nested failures cannot commit business effects", async () => {
		for (const kind of ["sql", "nested", "undefined"]) {
			const intent = await fixture();
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					try {
						if (kind === "sql") await guard.executor.query("SELECT missing_column FROM document");
						if (kind === "nested")
							await guard.executor.transaction({ behavior: "immediate" }, async () => {});
					} catch {}
					return kind === "undefined" ? undefined : {};
				}),
			).rejects.toBeDefined();
			await unchanged(intent);
		}
	});

	test("SQLite TEMP journal shadows cannot divert committed receipt or outbox durability", async () => {
		const intent = await fixture();
		await executor.query(
			"CREATE TEMP TABLE protected_receipt_v1 AS SELECT * FROM main.protected_receipt_v1 WHERE 0",
		);
		await executor.query(
			"CREATE TEMP TABLE protected_outbox_v1 AS SELECT * FROM main.protected_outbox_v1 WHERE 0",
		);
		try {
			const result = await authority.forScope(scope).withAuthorizedTransaction(intent, update);
			expect(
				(
					await other.query(
						"SELECT receipt_id FROM main.protected_receipt_v1 WHERE idempotency_key=?",
						[intent.idempotencyKey],
					)
				).rows,
			).toEqual([{ receipt_id: result.receipt.receiptId }]);
			expect(
				(
					await other.query("SELECT event_id FROM main.protected_outbox_v1 WHERE receipt_id=?", [
						result.receipt.receiptId,
					])
				).rows,
			).toEqual([{ event_id: result.receipt.receiptId }]);
			if (driver !== "libsql") {
				expect((await executor.query("SELECT * FROM temp.protected_receipt_v1")).rows).toHaveLength(
					0,
				);
				expect((await executor.query("SELECT * FROM temp.protected_outbox_v1")).rows).toHaveLength(
					0,
				);
			} else
				expect(
					(
						await executor.query(
							"SELECT name FROM sqlite_temp_schema WHERE name LIKE 'protected_%'",
						)
					).rows,
				).toHaveLength(0);
			expect(await authority.forScope(scope).lookupReceipt(intent)).toEqual(result.receipt);
			const worker = createSqliteProtectedWriteOutbox({
				executor,
				tablePrefix: "protected",
				environmentId: "test",
			});
			const claim = (await worker.claim({ limit: 100, leaseMs: 1000 })).find(
				(row) => row.eventId === result.receipt.receiptId,
			);
			if (!claim) throw new Error("Missing durable event");
			expect(await worker.acknowledge(claim.deliveryToken)).toBe(true);
		} finally {
			await executor.query("DROP TABLE IF EXISTS temp.protected_outbox_v1");
			await executor.query("DROP TABLE IF EXISTS temp.protected_receipt_v1");
		}
	});
	test("SQLite lost COMMIT acknowledgement reconciles without rerunning the callback", async () => {
		const intent = await fixture();
		let calls = 0;
		loseCommitAcknowledgement = true;
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				return update(guard);
			}),
		).rejects.toMatchObject({ code: "COMMIT_OUTCOME_UNKNOWN" });
		const receipt = await authority.forScope(scope).lookupReceipt(intent);
		expect(receipt).toBeDefined();
		expect(
			(
				await authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					calls++;
					return update(guard);
				})
			).status,
		).toBe("replayed");
		expect(calls).toBe(1);
	});
	test("SQLite complete projection covers groups, absence and stale fact rejection", async () => {
		const intent = await fixture([]);
		await executor.query(
			"UPDATE identity_projection SET groups=?, revision=revision+1 WHERE id='actor'",
			[JSON.stringify([{ type: "team", id: "editors" }])],
		);
		await executor.query(
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'team','editors','editor',0,'user','owner')`,
			[intent.resource.id],
		);
		const principal = await projection.identity.resolvePrincipalInTransaction({
			executor,
			tenantId: "tenant",
			subject: actor,
		});
		expect(principal.principal.groups).toEqual([{ type: "team", id: "editors" }]);
		await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		await executor.query(
			"UPDATE identity_projection SET groups='[]',revision=revision+1 WHERE id='actor'",
		);
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			expect(
				await projection.revalidateAuthorizationFacts({
					executor: tx,
					tenantId: "tenant",
					facts: principal.principal.authorizationFacts ?? [],
				}),
			).toBe("conflict");
			expect(
				await projection.lockEligibleSubjects({
					executor: tx,
					tenantId: "tenant",
					subjects: [actor, owner],
					ownerCandidates: [owner],
				}),
			).toBe(true);
		});
		await expect(
			authority
				.forScope(scope)
				.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: crypto.randomUUID(), postVersion: "3" },
					update,
				),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect(
			(
				await projection.identity.resolvePrincipalInTransaction({
					executor,
					tenantId: "tenant",
					subject: { type: "user", id: "absent" },
				})
			).principal.eligible,
		).toBe(false);
	});
	test("SQLite journal corruption and incompatible migration fail closed", async () => {
		const intent = await fixture();
		await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		const metadata = (
			await executor.query(
				"SELECT metadata FROM main.protected_receipt_v1 WHERE idempotency_key=?",
				[intent.idempotencyKey],
			)
		).rows[0]?.metadata;
		await executor.query(
			"UPDATE main.protected_receipt_v1 SET metadata='invalid' WHERE idempotency_key=?",
			[intent.idempotencyKey],
		);
		try {
			await expect(authority.forScope(scope).lookupReceipt(intent)).rejects.toMatchObject({
				code: "MUTATION_JOURNAL_CORRUPT",
			});
		} finally {
			await executor.query(
				"UPDATE main.protected_receipt_v1 SET metadata=? WHERE idempotency_key=?",
				[String(metadata), intent.idempotencyKey],
			);
		}
		await executor.query("CREATE TABLE incompatible_receipt_v1 (id TEXT)");
		await expect(
			applyProtectedWriteMigrations(executor, { tablePrefix: "incompatible" }),
		).rejects.toThrow("Incompatible protected-write schema");
		await executor.query("DROP TABLE incompatible_receipt_v1");
	});

	test("SQLite identity and membership expiry crossing seal roll back exact millisecond authority", async () => {
		for (const kind of ["identity", "membership"]) {
			const intent = await fixture(kind === "membership" ? [] : ["editor"]);
			const expiry =
				Number((await executor.query(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`)).rows[0]?.now_ms) + 800;
			if (kind === "identity")
				await executor.query("UPDATE identity_projection SET expires_at=? WHERE id='actor'", [
					expiry,
				]);
			else
				await executor.query(
					`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at) VALUES ('tenant',?,'user','actor','editor',0,'user','owner',?)`,
					[intent.resource.id, expiry],
				);
			let calls = 0;
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					calls++;
					await update(guard);
					await new Promise((resolve) =>
						setTimeout(resolve, Math.max(1, expiry - Date.now() + 50)),
					);
					return {};
				}),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
			expect(calls).toBe(1);
			await unchanged(intent);
		}
	});

	function definitionFor(storage: typeof adapter) {
		return defineSharing({
			policy: definePolicy({
				...managedWritePolicy,
				roles: {
					...managedWritePolicy.roles,
					boolean_editor: {
						scope: "document",
						rules: [
							{
								effect: "allow",
								permission: "document:update",
								where: { fact: "resource.enabled", operator: "equals", value: true },
							},
						],
					},
					integer_editor: {
						scope: "document",
						rules: [
							{
								effect: "allow",
								permission: "document:update",
								where: { fact: "resource.score", operator: "equals", value: 5 },
							},
						],
					},
					owner: { scope: "document", rules: [{ effect: "allow", permission: "document:update" }] },
				},
			} as never),
			resources: {
				document: {
					adapter: storage,
					ownershipRole: "owner",
					memberRoles: { editor: "editor", blocked: "blocked", title_editor: "title_editor" },
					actions: { update: "document:update" },
					management: {
						members: "document:update",
						invitations: "document:update",
						ownership: "document:update",
					},
				},
			},
		});
	}
	async function secondarySharing() {
		const storage = createSqliteSharingAdapter({
			executor: other,
			resource: descriptor,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const policyStore = createSqlitePolicyStore({
			executor: other,
			busyRetry: { attempts: 80, backoffMs: () => 5 },
		});
		const versioned = await createVersionedSharing({
			definition: definitionFor(storage),
			policyStore,
			identity: {
				async resolvePrincipal(input) {
					return (
						await projection.identity.resolvePrincipalInTransaction({ executor: other, ...input })
					).principal;
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		return {
			storage,
			policyStore,
			versioned,
			protected: createSqliteProtectedWriteAdapter({
				adapter: storage,
				sharing: versioned,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "test",
				journalPrefix: "protected",
				managed: managedDescriptor,
			}),
		};
	}
	test("SQLite concurrent identical intents on independent connections commit one business outcome", async () => {
		const intent = await fixture();
		const secondary = await secondarySharing();
		let calls = 0;
		const committed = await authority
			.forScope(scope)
			.withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				await expect(
					secondary.protected.forScope(scope).withAuthorizedTransaction(intent, async (second) => {
						calls++;
						return update(second);
					}),
				).rejects.toThrow("locked");
				return update(guard);
			});
		expect(await secondary.protected.forScope(scope).lookupReceipt(intent)).toEqual(
			committed.receipt,
		);
		expect(
			await secondary.protected.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				return update(guard);
			}),
		).toEqual({ status: "replayed", receipt: committed.receipt });
		expect(calls).toBe(1);
		expect(
			(
				await other.query("SELECT event_id FROM main.protected_outbox_v1 WHERE receipt_id=?", [
					committed.receipt.receiptId,
				])
			).rows,
		).toHaveLength(1);
	});
	test("SQLite existing Sharing grant and revoke remain compatible with protected updates", async () => {
		const intent = await fixture([]);
		const secondary = await secondarySharing();
		const ownerSharing = secondary.versioned.forTenant({ tenantId: "tenant", actor: owner });
		const before = await adapter.readAccess({
			tenantId: "tenant",
			resourceId: intent.resource.id,
			requiredEligibleSubjects: [owner],
		});
		expect(
			await ownerSharing.execute({
				kind: "grantRole",
				resource: intent.resource,
				subject: actor,
				role: "editor",
				idempotencyKey: crypto.randomUUID(),
			}),
		).toMatchObject({ ok: true });
		const stale = await createSharingCore({ sharing: secondary.versioned }).run({
			operation: "sharing.executeIfUnchanged",
			context: { tenantId: "tenant", actor: owner },
			headers: new Headers(),
			request: new Request("http://localhost", {
				method: "POST",
				body: JSON.stringify({
					command: {
						kind: "revokeMember",
						resource: intent.resource,
						subject: actor,
						idempotencyKey: crypto.randomUUID(),
					},
					expectedSharingRevision: before?.sharingRevision,
				}),
			}),
		});
		expect(await stale.json()).toMatchObject({ ok: false, code: "SHARING_REVISION_CHANGED" });

		await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		expect(
			await ownerSharing.execute({
				kind: "revokeMember",
				resource: intent.resource,
				subject: actor,
				idempotencyKey: crypto.randomUUID(),
			}),
		).toMatchObject({ ok: true });
		await expect(
			authority
				.forScope(scope)
				.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: crypto.randomUUID(), postVersion: "3" },
					update,
				),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
	});
	test("SQLite lifecycle delete and recreate preserve receipts and reject the prior incarnation", async () => {
		const intent = await fixture();
		const committed = await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		const before = await adapter.readAccess({
			tenantId: "tenant",
			resourceId: intent.resource.id,
			requiredEligibleSubjects: [owner],
		});
		if (!before) throw new Error("Missing lifecycle snapshot");
		expect(
			await adapter.withLifecycleTransaction((tx) =>
				adapter.resourceDeletedInTransaction(tx, {
					tenantId: "tenant",
					resourceId: intent.resource.id,
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: crypto.randomUUID(),
					idempotencyFingerprint: "delete-protected",
					occurredAt: new Date(),
					expectedResourceVersion: before.resourceVersion,
					expectedSharingRevision: before.sharingRevision,
					deleteResource: async (local) => {
						const deleted = await local.query(
							"DELETE FROM document WHERE tenant_id=? AND id=? AND version=? RETURNING id",
							["tenant", intent.resource.id, before.resourceVersion],
						);
						return deleted.rows.length === 1 ? "applied" : "conflict";
					},
				}),
			),
		).toBe("applied");
		expect(await authority.forScope(scope).lookupReceipt(intent)).toEqual(committed.receipt);
		await executor.query(
			"INSERT INTO document(tenant_id,id,version,title) VALUES ('tenant',?,'1','before')",
			[intent.resource.id],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: intent.resource.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		await expect(
			authority
				.forScope(scope)
				.withAuthorizedTransaction({ ...intent, idempotencyKey: crypto.randomUUID() }, update),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		const incarnation = String(
			(
				await executor.query(`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`, [
					intent.resource.id,
				])
			).rows[0]?.incarnation_id,
		);
		expect(incarnation).not.toBe(intent.incarnationId);
		expect(
			(
				await authority
					.forScope(scope)
					.withAuthorizedTransaction(
						{ ...intent, incarnationId: incarnation, idempotencyKey: crypto.randomUUID() },
						update,
					)
			).status,
		).toBe("committed");
	});

	test("SQLite raw intent capture rejects lossy non-JSON values without running user code", async () => {
		const intent = await fixture();
		let calls = 0;
		const accessor = Object.defineProperty({}, "value", {
			enumerable: true,
			get() {
				calls++;
				return "unsafe";
			},
		});
		for (const payload of [
			new Date(),
			Number.NaN,
			Infinity,
			1n,
			{
				toJSON() {
					calls++;
					return {};
				},
			},
			accessor,
		])
			await expect(
				authority
					.forScope(scope)
					.withAuthorizedTransaction({ ...intent, payload }, async (guard) => {
						calls++;
						return update(guard);
					}),
			).rejects.toBeDefined();
		expect(calls).toBe(0);
		await unchanged(intent);
	});
	test("SQLite managed mapping digest normalizes nullable false and rejects reordered columns", async () => {
		const intent = await fixture();
		const input = { ...intent, expectedVersion: "1", patch: { title: "after" } };
		const committed = await authority.forScope(scope).withManagedUpdate(input);
		const equivalent = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: {
				...managedDescriptor,
				fields: managedDescriptor.fields
					.map((field) => ({ ...field, nullable: "nullable" in field ? field.nullable : false }))
					.reverse(),
			},
		});
		expect(await equivalent.forScope(scope).withManagedUpdate(input)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		const fresh = await fixture();
		const reordered = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: {
				...managedDescriptor,
				target: {
					...managedDescriptor.target,
					userColumns: [...managedDescriptor.target.userColumns].reverse(),
				},
			},
		});
		await expect(
			reordered
				.forScope(scope)
				.withManagedUpdate({ ...fresh, expectedVersion: "1", patch: { title: "after" } }),
		).rejects.toThrow("projection does not match schema");
		await unchanged(fresh);
	});

	test("SQLite policy publication cannot interleave and the next protected snapshot sees the deny", async () => {
		const intent = await fixture();
		const initial = await store.readActivePointer();
		if (!initial.digest) throw new Error("Missing policy");
		const previous = await store.readVersion({ digest: initial.digest });
		if (!previous) throw new Error("Missing policy version");
		const next = definePolicy({
			...JSON.parse(previous.document),
			roles: {
				...JSON.parse(previous.document).roles,
				editor: { scope: "document", rules: [{ effect: "deny", permission: "document:update" }] },
			},
		});
		const digest = policyDigest(next);
		const at = new Date();
		await store.saveVersion({
			version: { digest, document: canonicalPolicyJson(next), createdAt: at, createdBy: owner },
			audit: {
				id: crypto.randomUUID(),
				action: "policy.version_saved",
				actor: owner,
				occurredAt: at,
			},
		});
		const publisher = createSqlitePolicyStore({ executor: other, busyRetry: { attempts: 1 } });
		const request = {
			digest,
			expectedGeneration: initial.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: {
				id: crypto.randomUUID(),
				action: "policy.activated" as const,
				actor: owner,
				occurredAt: at,
			},
		};
		await authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			await expect(publisher.activate(request)).rejects.toThrow("locked");
			return update(guard);
		});
		expect((await publisher.activate(request)).status).toBe("activated");
		try {
			await expect(
				authority
					.forScope(scope)
					.withAuthorizedTransaction(
						{ ...intent, idempotencyKey: crypto.randomUUID(), postVersion: "3" },
						update,
					),
			).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		} finally {
			const current = await store.readActivePointer();
			expect(
				(
					await store.activate({
						...request,
						digest: initial.digest,
						expectedGeneration: current.generation,
						audit: { ...request.audit, id: crypto.randomUUID() },
					})
				).status,
			).toBe("activated");
		}
	});
	test("SQLite common seal rejects clock regression and accepts a non-decreasing clock", async () => {
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			const started = Number(
				(await tx.query(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`)).rows[0]?.now_ms,
			);
			expect(await sealSqliteAuthorization(tx, started, 1000, [])).toBeString();
			await expect(sealSqliteAuthorization(tx, started + 10000, 20000, [])).rejects.toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
			});
		});
	});
	test("SQLite journal main and TEMP triggers cannot erase atomic receipts or events", async () => {
		for (const temporary of [false, true])
			for (const table of ["protected_receipt_v1", "protected_outbox_v1"]) {
				const intent = await fixture();
				const erase = `CREATE ${temporary ? "TEMP " : ""}TRIGGER journal_erase AFTER INSERT ON main.${table} BEGIN DELETE FROM ${table}; END`;
				await executor.query(erase);
				// libSQL: a TEMP trigger must also live on the actual protected write connection.
				writeTempTriggerInstalls = 0;
				if (temporary && driver === "libsql") writeTempTrigger = erase;
				const outbox = async () =>
					(await executor.query("SELECT count(*) AS n FROM main.protected_outbox_v1")).rows[0];
				const outboxBefore = await outbox();
				try {
					await expect(
						authority.forScope(scope).withAuthorizedTransaction(intent, update),
					).rejects.toThrow();
					if (temporary && driver === "libsql") expect(writeTempTriggerInstalls).toBe(1);
					await unchanged(intent);
					expect(await outbox()).toEqual(outboxBefore);
					if (temporary && driver === "libsql")
						await executor.query(
							`CREATE TEMP TRIGGER journal_erase AFTER INSERT ON main.${table} BEGIN DELETE FROM ${table}; END`,
						);
					await expect(
						applyProtectedWriteMigrations(executor, { tablePrefix: "protected" }),
					).rejects.toThrow();
				} finally {
					writeTempTrigger = undefined;
					await executor.query(
						`DROP TRIGGER IF EXISTS ${temporary ? "temp" : "main"}.journal_erase`,
					);
				}
			}
	});
	test("SQLite journal worker guards are atomic and receipt replay survives trigger drift", async () => {
		const intent = await fixture();
		const committed = await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: "protected",
			environmentId: "test",
		});
		const claim = (await worker.claim({ limit: 100, leaseMs: 10000 })).find(
			(item) => item.eventId === committed.receipt.receiptId,
		);
		if (!claim) throw new Error("Missing event");
		for (const temporary of [false, true]) {
			await executor.query(
				`CREATE ${temporary ? "TEMP " : ""}TRIGGER journal_worker AFTER UPDATE ON main.protected_outbox_v1 BEGIN DELETE FROM protected_outbox_v1; END`,
			);
			try {
				await expect(worker.claim({ limit: 100, leaseMs: 1000 })).rejects.toThrow();
				if (temporary && driver === "libsql")
					await executor.query(
						"CREATE TEMP TRIGGER journal_worker AFTER UPDATE ON main.protected_outbox_v1 BEGIN DELETE FROM protected_outbox_v1; END",
					);
				await expect(worker.acknowledge(claim.deliveryToken)).rejects.toThrow();
				expect(await authority.forScope(scope).withAuthorizedTransaction(intent, update)).toEqual({
					status: "replayed",
					receipt: committed.receipt,
				});
			} finally {
				await executor.query(
					`DROP TRIGGER IF EXISTS ${temporary ? "temp" : "main"}.journal_worker`,
				);
			}
		}
		expect(await worker.acknowledge(claim.deliveryToken)).toBe(true);
	});
	test("SQLite managed rejects lone Unicode surrogates before writing", async () => {
		const intent = await fixture();
		for (const patch of [{ title: "\ud800" }, { title: "\udfff" }])
			expect(() =>
				authority.forScope(scope).withManagedUpdate({ ...intent, expectedVersion: "1", patch }),
			).toThrow("well-formed Unicode");
		expect(() =>
			authority.forScope(scope).withManagedUpdate({
				...intent,
				expectedVersion: "1",
				postVersion: "\ud800",
				patch: { title: "after" },
			}),
		).toThrow("well-formed Unicode");
		await unchanged(intent);
	});

	test("SQLite native boolean and integer projections authorize both before and after state", async () => {
		for (const field of ["enabled", "score"] as const) {
			const role = field === "enabled" ? "boolean_editor" : "integer_editor";
			const allowed = field === "enabled" ? true : 5;
			const denied = field === "enabled" ? false : 6;
			for (const phase of ["before", "after", "allowed"]) {
				const intent = await fixture([role]);
				await executor.query(`UPDATE document SET "${field}"=? WHERE id=?`, [
					phase === "before" ? (field === "enabled" ? 0 : 6) : field === "enabled" ? 1 : 5,
					intent.resource.id,
				]);
				const input = {
					...intent,
					expectedVersion: "1",
					patch:
						phase === "allowed"
							? { title: "after" }
							: { [field]: phase === "before" ? allowed : denied },
				};
				if (phase === "allowed")
					expect((await authority.forScope(scope).withManagedUpdate(input)).status).toBe(
						"committed",
					);
				else {
					await expect(authority.forScope(scope).withManagedUpdate(input)).rejects.toMatchObject({
						code: "PROTECTED_WRITE_DENIED",
					});
					await unchanged(intent);
				}
			}
		}
	});
	test("SQLite malformed local projection JSON and group facts fail closed with typed errors", async () => {
		for (const groups of ["{", "[null]", '[{"type":"group","id":""}]']) {
			const intent = await fixture();
			await executor.query("UPDATE identity_projection SET groups=? WHERE id='actor'", [groups]);
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, update),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
			await unchanged(intent);
		}
	});
	test("SQLite unmapped REAL BLOB and wide INTEGER retain exact physical evidence", async () => {
		const intent = await fixture();
		await executor.query("ALTER TABLE document ADD COLUMN exact_real REAL");
		await executor.query("ALTER TABLE document ADD COLUMN exact_blob BLOB");
		await executor.query("ALTER TABLE document ADD COLUMN resource_id INTEGER");
		try {
			await executor.query(
				"UPDATE document SET exact_real=1.25,exact_blob=X'0001FF',resource_id=9223372036854775807 WHERE id=?",
				[intent.resource.id],
			);
			let projected = 0;
			const storage = createSqliteSharingAdapter({
				executor,
				resource: {
					...descriptor,
					resourceFromRow(row) {
						expect(row.exact_real).toBe(1.25);
						expect(
							Array.from(
								row.exact_blob instanceof ArrayBuffer
									? new Uint8Array(row.exact_blob)
									: (row.exact_blob as Uint8Array),
							),
						).toEqual([0, 1, 255]);
						expect(row.resource_id).toBe("9223372036854775807");
						expect(row.enabled).toBe(0);
						projected++;
						return descriptor.resourceFromRow(row);
					},
				},
				fencePolicy: fence,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			});
			const versioned = await createVersionedSharing({
				definition: definitionFor(storage),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
			});
			const protectedAdapter = createSqliteProtectedWriteAdapter({
				adapter: storage,
				sharing: versioned,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "test",
				journalPrefix: "protected",
				managed: {
					...managedDescriptor,
					target: {
						...managedDescriptor.target,
						userColumns: [
							...managedDescriptor.target.userColumns,
							"exact_real",
							"exact_blob",
							"resource_id",
						],
					},
				},
			});
			await protectedAdapter
				.forScope(scope)
				.withManagedUpdate({ ...intent, expectedVersion: "1", patch: { title: "after" } });
			expect(projected).toBeGreaterThanOrEqual(2);
			expect(
				(
					await other.query(
						"SELECT exact_real,hex(exact_blob) AS blob,CAST(resource_id AS TEXT) AS integer_value FROM document WHERE id=?",
						[intent.resource.id],
					)
				).rows[0],
			).toEqual({ exact_real: 1.25, blob: "0001FF", integer_value: "9223372036854775807" });
		} finally {
			await executor.query("ALTER TABLE document DROP COLUMN resource_id");
			await executor.query("ALTER TABLE document DROP COLUMN exact_blob");
			await executor.query("ALTER TABLE document DROP COLUMN exact_real");
		}
	});
	test("SQLite managed binding rejects internal aliases and mismatched identity column casing", () => {
		for (const userColumns of [
			[...managedDescriptor.target.userColumns, "__rolebook_resource_version"],
			[...managedDescriptor.target.userColumns, "__ROLEBOOK_SHARING_REVISION"],
			managedDescriptor.target.userColumns.map((column) =>
				column === "tenant_id" ? "TENANT_ID" : column,
			),
		])
			expect(() =>
				createSqliteProtectedWriteAdapter({
					adapter,
					sharing,
					identity: projection.identity,
					environmentId: "test",
					authorityEpoch: "test",
					journalPrefix: "protected",
					managed: { ...managedDescriptor, target: { ...managedDescriptor.target, userColumns } },
				}),
			).toThrow();
	});
	async function batchFixture() {
		const first = await fixture(["editor"]),
			second = await fixture(["editor"]);
		return {
			idempotencyKey: crypto.randomUUID(),
			updates: [first, second]
				.map((item) => ({
					resource: item.resource,
					action: item.action,
					incarnationId: item.incarnationId,
					expectedVersion: "1",
					postVersion: "2",
					patch: { title: "batch" },
				}))
				.sort((a, b) => (a.resource.id < b.resource.id ? -1 : 1)),
		};
	}
	const batchScope = { tenantId: "tenant", actor: owner };
	async function batchRows(input: Awaited<ReturnType<typeof batchFixture>>) {
		return Promise.all(
			input.updates.map(
				async (item) =>
					(
						await executor.query("SELECT version,title FROM document WHERE id=?", [
							item.resource.id,
						])
					).rows[0],
			),
		);
	}
	test("managed batch final seal rejects an earlier resource membership expiring during a later item", async () => {
		const input = await batchFixture();
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments='[]' WHERE id='actor'",
		);
		const expiry = Date.now() + 800;
		for (let i = 0; i < input.updates.length; i++)
			await executor.query(
				`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at) VALUES ('tenant',?,'user','actor','editor',0,'user','owner',?)`,
				[present(input.updates[i]).resource.id, i === 0 ? expiry : null],
			);
		let resolves = 0;
		const delayed = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					resolves++;
					if (resolves === 2)
						await new Promise((resolve) =>
							setTimeout(resolve, Math.max(1, expiry - Date.now() + 50)),
						);
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		await expect(delayed.forScope(scope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
		});
		expect(resolves).toBe(2);
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await delayed.forScope(scope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});

	test("managed batches on independent connections cannot interleave; stale competing batch rolls back", async () => {
		const input = await batchFixture();
		const otherAdapter = createSqliteSharingAdapter({
			executor: other,
			resource: descriptor,
			fencePolicy: fence,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const otherSharing = await buildSharing(
			otherAdapter,
			createSqlitePolicyStore({ executor: other }),
		);
		const competitor = createSqliteProtectedWriteAdapter({
			adapter: otherAdapter,
			sharing: otherSharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		let entered!: () => void, release!: () => void;
		const reached = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const held = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					if (++calls === 1) {
						entered();
						await blocked;
					}
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		const competing = {
			...input,
			idempotencyKey: crypto.randomUUID(),
			updates: [...input.updates].reverse(),
		};
		const pending = held.forScope(batchScope).withManagedUpdates(input);
		await reached;
		try {
			await expect(
				competitor.forScope(batchScope).withManagedUpdates(competing),
			).rejects.toBeDefined();
		} finally {
			release();
		}
		expect((await pending).status).toBe("committed");
		await expect(
			competitor.forScope(batchScope).withManagedUpdates(competing),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		expect(
			await competitor.forScope(batchScope).lookupManagedUpdatesReceipt(competing),
		).toBeUndefined();
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
	});

	test("managed batch rechecks earlier physical post-state after later work", async () => {
		const input = await batchFixture();
		let resolves = 0;
		const interfered = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					// A deliberately faulty trusted dependency changes an already processed row.
					if (++resolves === 2)
						await value.executor.query("UPDATE document SET title='interfered' WHERE id=?", [
							present(input.updates[0]).resource.id,
						]);
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		await expect(interfered.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
		});
		expect(resolves).toBe(2);
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(
			await interfered.forScope(batchScope).lookupManagedUpdatesReceipt(input),
		).toBeUndefined();
	});

	test("managed batch has one lifetime budget rather than one budget per item", async () => {
		const input = await batchFixture();
		let resolves = 0;
		const bounded = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					resolves++;
					await new Promise((resolve) => setTimeout(resolve, 600));
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
			maxLifetimeMs: 1000,
		});
		await expect(bounded.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_TIMEOUT",
		});
		expect(resolves).toBe(2);
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await bounded.forScope(batchScope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});

	test("batch receipt/operator interoperability preserves replay and fences retried delivery", async () => {
		const environmentId = crypto.randomUUID();
		const configured = { executor, tablePrefix: "protected", environmentId };
		const batchAuthority = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId,
			authorityEpoch: "interop-epoch",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		const outcomes = createSqliteProtectedWriteReceipts({
			receiptRoute: batchAuthority.receiptRoute(),
		});
		const worker = createSqliteProtectedWriteOutbox(configured);
		const input = await batchFixture();
		expect(await outcomes.forScope(batchScope).lookup(input)).toBeUndefined();
		const committed = await batchAuthority.forScope(batchScope).withManagedUpdates(input);
		expect(await outcomes.forScope(batchScope).lookup(input)).toEqual(committed.receipt);
		expect(await outcomes.forScope(scope).lookup(input)).toBeUndefined();
		expect(
			await outcomes.forScope({ ...batchScope, tenantId: "foreign" }).lookup(input),
		).toBeUndefined();
		expect(
			await createSqliteProtectedWriteReceipts({
				receiptRoute: createSqliteProtectedWriteAdapter({
					adapter,
					sharing,
					identity: projection.identity,
					environmentId: "foreign",
					authorityEpoch: "interop-epoch",
					journalPrefix: "protected",
					managed: managedDescriptor,
				}).receiptRoute(),
			})
				.forScope(batchScope)
				.lookup(input),
		).toBeUndefined();
		expect(
			await batchAuthority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [...input.updates].reverse() }),
		).toEqual({ status: "replayed", receipt: committed.receipt });
		await expect(
			batchAuthority
				.forScope(batchScope)
				.withManagedUpdate({ ...present(input.updates[0]), idempotencyKey: input.idempotencyKey }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		await expect(
			batchAuthority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [present(input.updates[0])] }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		expect(await worker.inspectPending({ limit: 10 })).toEqual([
			{
				eventId: committed.receipt.receiptId,
				kind: "protected.update.batch.committed",
				generation: "0",
				state: "ready",
			},
		]);
		const first = present((await worker.claim({ limit: 10, leaseMs: 10000 }))[0]);
		expect(first.eventId).toBe(committed.receipt.receiptId);
		expect(first.payload).toMatchObject({
			actor: batchScope.actor,
			updates: input.updates.map((item) => ({
				resource: item.resource,
				version: item.postVersion,
			})),
		});
		expect((await worker.inspectPending({ limit: 10 }))[0]?.state).toBe("leased");
		expect(
			await createSqliteProtectedWriteOutbox({ ...configured, environmentId: "foreign" }).retry(
				first.deliveryToken,
				{ delayMs: 0 },
			),
		).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(true);
		expect(await worker.acknowledge(first.deliveryToken)).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		const second = present((await worker.claim({ limit: 10, leaseMs: 10000 }))[0]);
		expect(second.eventId).toBe(first.eventId);
		expect(second.payload).toEqual(first.payload);
		expect(BigInt(second.deliveryToken.generation)).toBeGreaterThan(
			BigInt(first.deliveryToken.generation),
		);
		expect(await worker.acknowledge(second.deliveryToken)).toBe(true);
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await outcomes.forScope(batchScope).lookup(input)).toEqual(committed.receipt);
		expect((await batchAuthority.forScope(batchScope).withManagedUpdates(input)).status).toBe(
			"replayed",
		);
		expect(await worker.claim({ limit: 10, leaseMs: 10000 })).toEqual([]);
		const rejected = await batchFixture();
		present(rejected.updates[1]).expectedVersion = "stale";
		await expect(
			batchAuthority.forScope(batchScope).withManagedUpdates(rejected),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		expect(await outcomes.forScope(batchScope).lookup(rejected)).toBeUndefined();
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
	});

	test("managed batch commits one atomic receipt with all sharing revision domains and replays reordered input", async () => {
		const input = await batchFixture();
		const first = await authority.forScope(batchScope).withManagedUpdates(input);
		expect(first.status).toBe("committed");
		expect(first.receipt.metadata.revisions.filter((r) => r.domain === "sharing")).toHaveLength(2);
		expect(first.receipt.metadata.consistency.mode).toBe("consistentLocalSnapshot");
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
		expect(
			await authority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [...input.updates].reverse() }),
		).toEqual({ status: "replayed", receipt: first.receipt });
		expect(await authority.forScope(batchScope).lookupManagedUpdatesReceipt(input)).toEqual(
			first.receipt,
		);
		expect(await authority.forScope(scope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
		await expect(
			authority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [present(input.updates[0])] }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		await expect(
			authority
				.forScope(batchScope)
				.withManagedUpdate({ ...present(input.updates[0]), idempotencyKey: input.idempotencyKey }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});
	test("managed batch rolls back earlier DML when the last version is stale", async () => {
		const input = await batchFixture();
		present(input.updates[1]).expectedVersion = "stale";
		await expect(authority.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
		});
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await authority.forScope(batchScope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});
	test("managed batch validates bounded distinct resources and captures all input before await", async () => {
		const input = await batchFixture();
		for (const updates of [
			[],
			[present(input.updates[0]), present(input.updates[0])],
			Array(33).fill(input.updates[0]),
		])
			expect(() =>
				authority.forScope(batchScope).withManagedUpdates({ ...input, updates }),
			).toThrow();
		const pending = authority.forScope(batchScope).withManagedUpdates(input);
		present(input.updates[0]).patch.title = "late mutation";
		expect((await pending).status).toBe("committed");
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
	});
	test("managed batch denial on a later resource rolls back the earlier authorized write", async () => {
		const input = await batchFixture();
		const assignments = input.updates.map((item, i) => ({
			subject: actor,
			role: i === 0 ? "editor" : "blocked",
			scope: { resource: item.resource, appliesTo: "self" },
		}));
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments=? WHERE id='actor'",
			[JSON.stringify(assignments)],
		);
		await expect(authority.forScope(scope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_DENIED",
		});
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await authority.forScope(scope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});

	test("managed batch recovers a lost commit acknowledgement as one durable outcome", async () => {
		const input = await batchFixture();
		loseCommitAcknowledgement = true;
		await expect(authority.forScope(batchScope).withManagedUpdates(input)).rejects.toBeDefined();
		const receipt = await authority.forScope(batchScope).lookupManagedUpdatesReceipt(input);
		expect(receipt).toBeDefined();
		if (!receipt) throw new Error("Missing batch receipt");
		expect(await authority.forScope(batchScope).withManagedUpdates(input)).toEqual({
			status: "replayed",
			receipt,
		});
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
	});
	async function deletionFixture(roles: readonly string[] = ["editor"]) {
		const original = await fixture(roles);
		return {
			resource: original.resource,
			action: "delete",
			incarnationId: original.incarnationId,
			idempotencyKey: original.idempotencyKey,
			expectedVersion: "1",
		};
	}
	async function deletionRow(id: string) {
		return (
			await executor.query(`SELECT * FROM main.document WHERE tenant_id='tenant' AND id=?`, [id])
		).rows[0];
	}

	test("cross-lane managed delete retains receipt and payload through quarantine recovery and replay", async () => {
		const environmentId = crypto.randomUUID();
		const configured = { executor, tablePrefix: "protected", environmentId };
		const authority = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId,
			authorityEpoch: "delete-interop-epoch",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		const scoped = authority.forScope(scope);
		const receipts = createSqliteProtectedWriteReceipts({
			receiptRoute: authority.receiptRoute(),
		}).forScope(scope);
		const worker = createSqliteProtectedWriteOutbox(configured);
		const input = await deletionFixture();
		const committed = await scoped.withManagedDelete(input);
		expect(committed.status).toBe("committed");
		expect(await deletionRow(input.resource.id)).toBeUndefined();
		expect(await scoped.lookupManagedDeleteReceipt(input)).toEqual(committed.receipt);
		expect(await receipts.lookup({ idempotencyKey: input.idempotencyKey })).toEqual(
			committed.receipt,
		);
		const storedReceipts = (
			await executor.query(`SELECT * FROM protected_receipt_v1 WHERE environment_id=?`, [
				environmentId,
			])
		).rows;
		const storedPayloads = (
			await executor.query(
				`SELECT event_id, kind, payload FROM protected_outbox_v1 WHERE environment_id=?`,
				[environmentId],
			)
		).rows;
		expect(storedReceipts).toHaveLength(1);
		expect(storedPayloads).toHaveLength(1);
		expect(await worker.inspectPending({ limit: 10 })).toEqual([
			{
				eventId: committed.receipt.receiptId,
				kind: "protected.delete.committed",
				generation: "0",
				state: "ready",
			},
		]);
		const claims = await worker.claim({ limit: 10, leaseMs: 30000 });
		expect(claims).toHaveLength(1);
		const first = present(claims[0]);
		expect(first.eventId).toBe(committed.receipt.receiptId);
		expect(first.kind).toBe("protected.delete.committed");
		const dead = present(
			await worker.quarantine(first.deliveryToken, { reason: "acceptance sink rejected delete" }),
		);
		const letters = await worker.inspectDeadLetters({ limit: 10 });
		expect(letters).toHaveLength(1);
		expect(present(letters[0])).toMatchObject({
			eventId: first.eventId,
			kind: first.kind,
			quarantineToken: dead,
			reason: "acceptance sink rejected delete",
		});
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await worker.claim({ limit: 10, leaseMs: 30000 })).toEqual([]);
		expect(await worker.acknowledge(first.deliveryToken)).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await worker.requeue(dead)).toBe(true);
		expect(await worker.requeue(dead)).toBe(false);
		expect(await worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		const recovered = await worker.claim({ limit: 10, leaseMs: 30000 });
		expect(recovered).toHaveLength(1);
		const second = present(recovered[0]);
		expect(second.eventId).toBe(first.eventId);
		expect(second.kind).toBe(first.kind);
		expect(second.payload).toEqual(first.payload);
		expect(BigInt(second.deliveryToken.generation)).toBeGreaterThan(
			BigInt(first.deliveryToken.generation),
		);
		expect(await worker.acknowledge(first.deliveryToken)).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await worker.acknowledge(second.deliveryToken)).toBe(true);
		expect(await scoped.lookupManagedDeleteReceipt(input)).toEqual(committed.receipt);
		expect(await receipts.lookup({ idempotencyKey: input.idempotencyKey })).toEqual(
			committed.receipt,
		);
		expect(await scoped.withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		expect(await deletionRow(input.resource.id)).toBeUndefined();
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		expect(await worker.claim({ limit: 10, leaseMs: 30000 })).toEqual([]);
		expect(
			(
				await executor.query(`SELECT * FROM protected_receipt_v1 WHERE environment_id=?`, [
					environmentId,
				])
			).rows,
		).toEqual(storedReceipts);
		expect(
			(
				await executor.query(
					`SELECT event_id, kind, payload FROM protected_outbox_v1 WHERE environment_id=?`,
					[environmentId],
				)
			).rows,
		).toEqual(storedPayloads);
	});

	test("cross-lane managed delete rollback leaves no receipt or deliverable event", async () => {
		const environmentId = crypto.randomUUID();
		const configured = { executor, tablePrefix: "protected", environmentId };
		const authority = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId,
			authorityEpoch: "delete-interop-epoch",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
		const scoped = authority.forScope(scope);
		const receipts = createSqliteProtectedWriteReceipts({
			receiptRoute: authority.receiptRoute(),
		}).forScope(scope);
		const worker = createSqliteProtectedWriteOutbox(configured);
		const input = await deletionFixture();
		const before = await deletionRow(input.resource.id);
		let observedDeleted = false;
		deletionSealHook = async (tx) => {
			if (
				(await tx.query(`SELECT 1 FROM main.document WHERE id=?`, [input.resource.id])).rows
					.length === 0
			) {
				observedDeleted = true;
				await tx.query(`UPDATE identity_projection SET revision=revision+1 WHERE id='actor'`);
			}
		};
		try {
			await expect(scoped.withManagedDelete(input)).rejects.toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
			});
		} finally {
			deletionSealHook = undefined;
		}
		expect(observedDeleted).toBe(true);
		expect(await deletionRow(input.resource.id)).toEqual(before);
		expect(await scoped.lookupManagedDeleteReceipt(input)).toBeUndefined();
		expect(await receipts.lookup({ idempotencyKey: input.idempotencyKey })).toBeUndefined();
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		expect(await worker.claim({ limit: 10, leaseMs: 30000 })).toEqual([]);
		expect(
			(
				await executor.query(`SELECT * FROM protected_receipt_v1 WHERE environment_id=?`, [
					environmentId,
				])
			).rows,
		).toEqual([]);
		expect(
			(
				await executor.query(`SELECT * FROM protected_outbox_v1 WHERE environment_id=?`, [
					environmentId,
				])
			).rows,
		).toEqual([]);
	});

	test("managed deletion commits cleanup and retained evidence, replays across recreation", async () => {
		const unrelated = await deletionFixture();
		const input = await deletionFixture();
		await executor.query(
			`INSERT INTO document(tenant_id,id,version,title) VALUES ('other-namespace',?,'1','other namespace')`,
			[input.resource.id],
		);
		await executor.query(
			`INSERT INTO ${tables.member} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'user','actor','editor',0,'user','owner')`,
			[input.resource.id],
		);
		await executor.query(
			`INSERT INTO ${tables.invitation} (tenant_id,resource_id,invitation_id,recipient_subject_type,recipient_subject_id,role,token_digest,expires_at,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'invite','user','actor','editor','digest',9999999999999,0,'user','owner')`,
			[input.resource.id],
		);
		await executor.query(
			`INSERT INTO ${tables.idempotency} (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision,created_at) VALUES ('tenant',?,'prior','prior',1,0)`,
			[input.resource.id],
		);
		const revision = String((await deletionRow(input.resource.id))?.rolebook_sharing_revision);
		const result = await authority.forScope(scope).withManagedDelete(input);
		expect(result.status).toBe("committed");
		expect(await deletionRow(unrelated.resource.id)).toBeDefined();
		expect(
			(
				await executor.query(
					`SELECT title FROM document WHERE tenant_id='other-namespace' AND id=?`,
					[input.resource.id],
				)
			).rows,
		).toEqual([{ title: "other namespace" }]);

		expect(result.receipt.result).toEqual({
			deleted: true,
			resource: input.resource,
			incarnationId: input.incarnationId,
			version: "1",
		});
		expect(await deletionRow(input.resource.id)).toBeUndefined();
		for (const table of [tables.owner, tables.member, tables.invitation, tables.idempotency])
			expect(
				(
					await executor.query(
						`SELECT 1 FROM ${table} WHERE tenant_id='tenant' AND resource_id=?`,
						[input.resource.id],
					)
				).rows,
			).toHaveLength(0);
		for (const table of [tables.lifecycle, tables.revisionFloor])
			expect(
				(
					await executor.query(
						`SELECT 1 FROM ${table} WHERE tenant_id='tenant' AND resource_id=?`,
						[input.resource.id],
					)
				).rows,
			).toHaveLength(1);
		expect(
			(
				await executor.query(
					`SELECT incarnation_id FROM ${tables.audit} WHERE resource_id=? AND action='resource.deleted'`,
					[input.resource.id],
				)
			).rows,
		).toEqual([{ incarnation_id: input.incarnationId }]);
		expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt: result.receipt,
		});
		await executor.query(
			`INSERT INTO main.document(tenant_id,id,version,title) VALUES ('tenant',?,'1','replacement')`,
			[input.resource.id],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: input.resource.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		expect(
			BigInt(String((await deletionRow(input.resource.id))?.rolebook_sharing_revision)),
		).toBeGreaterThan(BigInt(revision));
		expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt: result.receipt,
		});
		expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toEqual(
			result.receipt,
		);
		for (const mode of ["descriptor", "epoch"]) {
			const changed = createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: mode === "epoch" ? "changed" : "test",
				journalPrefix: "protected",
				managed:
					mode === "descriptor"
						? { ...managedDescriptor, fields: managedDescriptor.fields.slice(0, 1) }
						: managedDescriptor,
			});
			await expect(changed.forScope(scope).lookupManagedDeleteReceipt(input)).rejects.toMatchObject(
				{ code: "IDEMPOTENCY_CONFLICT" },
			);
		}
		await expect(
			authority
				.forScope(scope)
				.withManagedDelete({ ...input, idempotencyKey: crypto.randomUUID() }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect((await deletionRow(input.resource.id))?.title).toBe("replacement");
		for (const change of [
			{ expectedVersion: "2" },
			{ action: "update" },
			{ incarnationId: "changed" },
		])
			await expect(
				authority.forScope(scope).withManagedDelete({ ...input, ...change }),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		expect(
			(
				await executor.query(`SELECT 1 FROM protected_receipt_v1 WHERE idempotency_key=?`, [
					input.idempotencyKey,
				])
			).rows,
		).toHaveLength(1);
		expect(
			(
				await executor.query(`SELECT 1 FROM protected_outbox_v1 WHERE event_id=?`, [
					result.receipt.receiptId,
				])
			).rows,
		).toHaveLength(1);
	});
	test("managed deletion rejects denied, stale and malformed requests without evidence", async () => {
		for (const roles of [[], ["title_editor"], ["editor", "blocked"]]) {
			const input = await deletionFixture(roles);
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toMatchObject({
				code: "PROTECTED_WRITE_DENIED",
			});
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		}
		const input = await deletionFixture();
		await expect(
			authority.forScope(scope).withManagedDelete({ ...input, expectedVersion: "wrong" }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		await expect(
			authority.forScope(scope).withManagedDelete({ ...input, incarnationId: "wrong" }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, patch: { title: "bad" } } as never),
		).toThrow();
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, expectedVersion: "" }),
		).toThrow();
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, idempotencyKey: "\ud800" }),
		).toThrow("Unicode");
		let getterCalls = 0;
		expect(() =>
			authority.forScope(scope).withManagedDelete({
				...input,
				get expectedVersion() {
					getterCalls++;
					return "1";
				},
			}),
		).toThrow("data properties");
		expect(getterCalls).toBe(0);
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, resource: new Date() } as never),
		).toThrow("plain data");
		expect(await deletionRow(input.resource.id)).toBeDefined();
	});
	test("managed deletion rolls back business row and lifecycle evidence after final identity rejection", async () => {
		const input = await deletionFixture();
		let observedDeleted = false;
		deletionSealHook = async (tx) => {
			if (
				(await tx.query(`SELECT 1 FROM main.document WHERE id=?`, [input.resource.id])).rows
					.length === 0
			) {
				observedDeleted = true;
				await tx.query(`UPDATE identity_projection SET revision=revision+1 WHERE id='actor'`);
			}
		};
		try {
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
			});
		} finally {
			deletionSealHook = undefined;
		}
		expect(observedDeleted).toBe(true);
		expect(await deletionRow(input.resource.id)).toBeDefined();
		expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		expect(
			(
				await executor.query(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows,
		).toHaveLength(0);
		expect(
			(
				await executor.query(`SELECT 1 FROM ${tables.owner} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows,
		).toHaveLength(1);
	});
	test("managed deletion retains original expiry dependencies after deleting their granting rows", async () => {
		for (const kind of ["identity", "membership"]) {
			const input = await deletionFixture(kind === "membership" ? [] : ["editor"]);
			const expiry = new Date(Date.now() + 1_000);
			if (kind === "identity")
				await executor.query(`UPDATE identity_projection SET expires_at=? WHERE id='actor'`, [
					expiry.getTime(),
				]);
			else
				await executor.query(
					`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at) VALUES ('tenant',?,'user','actor','editor',0,'user','owner',?)`,
					[input.resource.id, expiry.getTime()],
				);
			let observedDeleted = false;
			deletionSealHook = async (tx) => {
				if (
					(await tx.query(`SELECT 1 FROM main.document WHERE id=?`, [input.resource.id])).rows
						.length === 0
				) {
					observedDeleted = true;
					await new Promise((resolve) =>
						setTimeout(resolve, Math.max(1, expiry.getTime() - Date.now() + 30)),
					);
				}
			};
			try {
				await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toMatchObject({
					code: "CONSISTENCY_UNAVAILABLE",
				});
			} finally {
				deletionSealHook = undefined;
			}
			expect(observedDeleted).toBe(true);
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		}
	});
	test("managed deletion rejects extra foreign-key cascade targets before DML", async () => {
		const input = await deletionFixture();
		await executor.query(
			`CREATE TABLE delete_child(tenant_id TEXT,id TEXT, FOREIGN KEY(tenant_id,id) REFERENCES document(tenant_id,id) ON DELETE CASCADE)`,
		);
		try {
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toThrow("cascade");
		} finally {
			await executor.query("DROP TABLE delete_child");
		}
		expect(await deletionRow(input.resource.id)).toBeDefined();
	});
	test("managed deletion commits with the access-change delivery trigger installed, and refuses an altered one", async () => {
		const input = await deletionFixture();
		await applyAccessChangeDeliveryMigrations(executor, {
			tablePrefix: "deliverydelete",
			resources: [descriptor],
		});
		const trigger = `${tables.audit}_delivery_position`;
		try {
			const committed = await authority.forScope(scope).withManagedDelete(input);
			expect(committed.status).toBe("committed");
			// The trigger positioned the audit row the operation wrote.
			const positioned = (
				await executor.query(
					`SELECT count(*) AS count FROM main.${tables.audit} WHERE resource_id = ? AND delivery_seq IS NOT NULL`,
					[input.resource.id],
				)
			).rows[0];
			expect(Number(positioned?.count)).toBeGreaterThan(0);
			// An edited trigger is still a side effect managed writes refuse.
			const { sql } = (
				await executor.query("SELECT sql FROM main.sqlite_schema WHERE name = ?", [trigger])
			).rows[0] as { sql: string };
			await executor.query(`DROP TRIGGER main.${trigger}`);
			await executor.query(sql.replace("last_seq + 1", "last_seq + 2"));
			const next = await deletionFixture();
			await expect(authority.forScope(scope).withManagedDelete(next)).rejects.toThrow("triggers");
			// The counter the trigger writes is held to the same rules: no trigger on it, in main or
			// temp.
			await executor.query(`DROP TRIGGER main.${trigger}`);
			await executor.query(sql);
			for (const create of [
				"CREATE TRIGGER main.counter_side_effect AFTER UPDATE ON deliverydelete_access_position_v1 BEGIN SELECT 1; END",
				// A temp trigger lives on one connection; the libSQL client may write on another.
				...(driver === "libsql"
					? []
					: [
							"CREATE TEMP TRIGGER counter_side_effect AFTER UPDATE ON main.deliverydelete_access_position_v1 BEGIN SELECT 1; END",
						]),
			]) {
				await executor.query(create);
				try {
					await expect(
						authority.forScope(scope).withManagedDelete(await deletionFixture()),
					).rejects.toThrow("triggers");
				} finally {
					await executor.query("DROP TRIGGER IF EXISTS main.counter_side_effect");
					await executor.query("DROP TRIGGER IF EXISTS temp.counter_side_effect");
				}
			}
			// A temp table shadowing the counter, or a counter that is not a table, is refused too.
			const counter = "deliverydelete_access_position_v1";
			// Both need one connection: a temp table and a pragma are per connection, and the libSQL
			// client may run statements on another.
			const shadows =
				driver === "libsql"
					? []
					: [
							{
								apply: [`CREATE TEMP TABLE ${counter} (audit_table TEXT, last_seq INTEGER)`],
								undo: [`DROP TABLE temp.${counter}`],
							},
							{
								// The legacy rename leaves the trigger naming the original, now a view.
								apply: [
									"PRAGMA legacy_alter_table = ON",
									`ALTER TABLE main.${counter} RENAME TO ${counter}_saved`,
									`CREATE VIEW main.${counter} AS SELECT * FROM main.${counter}_saved`,
								],
								undo: [
									`DROP VIEW main.${counter}`,
									`ALTER TABLE main.${counter}_saved RENAME TO ${counter}`,
									"PRAGMA legacy_alter_table = OFF",
								],
							},
						];
			for (const shadow of shadows) {
				// The fixture writes an audit row, so it is made before the counter is shadowed.
				const input = await deletionFixture();
				for (const statement of shadow.apply) await executor.query(statement);
				try {
					await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toThrow(
						"ordinary permanent tables",
					);
				} finally {
					for (const statement of shadow.undo) await executor.query(statement);
				}
			}
		} finally {
			await executor.query(`DROP TRIGGER IF EXISTS main.${trigger}`);
		}
	});

	test("managed deletion recovers a lost COMMIT acknowledgement", async () => {
		const input = await deletionFixture();
		loseCommitAcknowledgement = true;
		await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toBeDefined();
		const receipt = present(await authority.forScope(scope).lookupManagedDeleteReceipt(input));
		expect(receipt).toBeDefined();
		expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt,
		});
		expect(await deletionRow(input.resource.id)).toBeUndefined();
	});

	test("managed deletion rejects trigger side effects on live and retained tables, including temp", async () => {
		const original = await deletionFixture();
		const completed = await authority.forScope(scope).withManagedDelete(original);
		for (const table of [
			"document",
			tables.member,
			tables.owner,
			tables.invitation,
			tables.idempotency,
			tables.audit,
			tables.lifecycle,
			tables.revisionFloor,
		]) {
			const input = await deletionFixture();
			await executor.query(
				`CREATE TRIGGER delete_side_effect AFTER DELETE ON ${table} BEGIN UPDATE identity_projection SET revision=revision+1; END`,
			);
			try {
				await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toThrow();
				expect(await deletionRow(input.resource.id)).toBeDefined();
				expect(await authority.forScope(scope).withManagedDelete(original)).toEqual({
					status: "replayed",
					receipt: completed.receipt,
				});
			} finally {
				await executor.query("DROP TRIGGER delete_side_effect");
			}
		}
		const input = await deletionFixture();
		if (driver === "libsql") injectDeleteTempTrigger = true;
		else
			await executor.query(
				`CREATE TEMP TRIGGER delete_temp_effect AFTER DELETE ON main.${tables.member} BEGIN UPDATE identity_projection SET revision=revision+1; END`,
			);
		try {
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toThrow("triggers");
		} finally {
			injectDeleteTempTrigger = false;
			if (driver !== "libsql") await executor.query("DROP TRIGGER delete_temp_effect");
		}
	});
	test("managed deletion owns SQLite writer through cleanup and final seal", async () => {
		const input = await deletionFixture();
		let sawDeleted = false;
		deletionSealHook = async (tx) => {
			if (
				(await tx.query("SELECT 1 FROM document WHERE id=?", [input.resource.id])).rows.length === 0
			) {
				sawDeleted = true;
				await expect(
					other.query(
						"UPDATE identity_projection SET eligible=0,revision=revision+1 WHERE id='actor'",
					),
				).rejects.toBeDefined();
				await expect(
					other.query("ALTER TABLE document ADD COLUMN concurrent_delete_drift TEXT"),
				).rejects.toBeDefined();
			}
		};
		try {
			expect((await authority.forScope(scope).withManagedDelete(input)).status).toBe("committed");
		} finally {
			deletionSealHook = undefined;
		}
		expect(sawDeleted).toBe(true);
	});
	test("managed deletion rejects a membership view hiding retained grants after delete", async () => {
		const input = await deletionFixture([]);
		await executor.query(
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'user','actor','editor',0,'user','owner')`,
			[input.resource.id],
		);
		const definitions = (
			await executor.query(
				"SELECT type,sql FROM main.sqlite_schema WHERE tbl_name=? AND sql IS NOT NULL ORDER BY type DESC",
				[tables.member],
			)
		).rows;
		const createTable = String(definitions.find((row) => row.type === "table")?.sql);
		await executor.query(`CREATE TABLE delete_member_backing AS SELECT * FROM ${tables.member}`);
		await executor.query(`DROP TABLE ${tables.member}`);
		await executor.query(
			`CREATE VIEW ${tables.member} AS SELECT * FROM delete_member_backing m WHERE EXISTS(SELECT 1 FROM document d WHERE d.tenant_id=m.tenant_id AND d.id=m.resource_id)`,
		);
		try {
			const failure = await authority
				.forScope(scope)
				.withManagedDelete(input)
				.then(
					() => undefined,
					(error) => error,
				);
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(failure).toBeInstanceOf(TypeError);
			expect(String(failure)).toContain("ordinary permanent");
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
			expect(
				(
					await executor.query("SELECT 1 FROM delete_member_backing WHERE resource_id=?", [
						input.resource.id,
					])
				).rows,
			).toHaveLength(1);
		} finally {
			await executor.query(`DROP VIEW ${tables.member}`);
			await executor.query(createTable);
			await executor.query(
				`INSERT INTO ${tables.member} SELECT m.* FROM delete_member_backing m WHERE EXISTS(SELECT 1 FROM document d WHERE d.tenant_id=m.tenant_id AND d.id=m.resource_id)`,
			);
			for (const definition of definitions)
				if (definition.type !== "table") await executor.query(String(definition.sql));
			await executor.query("DROP TABLE delete_member_backing");
		}
	});
	test("managed deletion rejects temporary shadows of its live authority tables", async () => {
		const input = await deletionFixture();
		if (driver === "libsql") injectDeleteTempShadow = true;
		else await executor.query(`CREATE TEMP TABLE ${tables.member}(shadow TEXT)`);
		try {
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toThrow(
				"ordinary permanent",
			);
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		} finally {
			injectDeleteTempShadow = false;
			if (driver !== "libsql") await executor.query(`DROP TABLE temp.${tables.member}`);
		}
	});
	async function fidelityState() {
		const result: unknown[] = [];
		for (const table of [
			"document",
			...Object.values(tables),
			"protected_receipt_v1",
			"protected_outbox_v1",
		]) {
			const columns = (await executor.query(`PRAGMA main.table_xinfo("${table}")`)).rows;
			const terms = columns.map((c) =>
				exactSqliteCellSql(`"${String(c.name).replaceAll('"', '""')}"`),
			);
			result.push(
				(
					await executor.query(
						`SELECT json_group_array(value) AS snapshot FROM (SELECT json_array(${terms.join(",")}) AS value FROM "${table}" ORDER BY value)`,
					)
				).rows,
			);
		}
		return result;
	}
	for (const mode of ["update", "delete"] as const)
		test(`fidelity rejects lossy policy text before managed ${mode}`, async () => {
			const input = await fixture(["text_gate"]);
			await executor.query(
				"UPDATE document SET title=CAST(X'6265666F72650064656E79' AS TEXT) WHERE id=?",
				[input.resource.id],
			);
			const before = await fidelityState();
			const operation =
				mode === "update"
					? authority
							.forScope(scope)
							.withManagedUpdate({ ...input, expectedVersion: "1", patch: { note: "changed" } })
					: authority.forScope(scope).withManagedDelete({
							resource: input.resource,
							action: "delete",
							incarnationId: input.incarnationId,
							idempotencyKey: input.idempotencyKey,
							expectedVersion: "1",
						});
			await expect(operation).rejects.toBeDefined();
			expect(await fidelityState()).toEqual(before);
		});
	test("fidelity rejects malformed UTF8 in unmapped authoritative text without persisted effects", async () => {
		const input = await fixture();
		await executor.query("UPDATE document SET title=CAST(X'FFFE' AS TEXT) WHERE id=?", [
			input.resource.id,
		]);
		const mapped = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: {
				...managedDescriptor,
				fields: managedDescriptor.fields.filter((f) => f.field !== "title"),
			},
		});
		const before = await fidelityState();
		await expect(
			mapped
				.forScope(scope)
				.withManagedUpdate({ ...input, expectedVersion: "1", patch: { note: "after" } }),
		).rejects.toBeDefined();
		expect(await fidelityState()).toEqual(before);
		await expect(
			mapped.forScope(scope).withManagedDelete({
				resource: input.resource,
				action: "delete",
				incarnationId: input.incarnationId,
				idempotencyKey: input.idempotencyKey,
				expectedVersion: "1",
			}),
		).rejects.toBeDefined();
		expect(await fidelityState()).toEqual(before);
	});
	test("fidelity batch rejection preserves earlier entries, receipts and events", async () => {
		const input = await batchFixture();
		const last = present(input.updates[1]);
		await executor.query("UPDATE document SET note=CAST(X'FF' AS TEXT) WHERE id=?", [
			last.resource.id,
		]);
		const before = await fidelityState();
		await expect(authority.forScope(batchScope).withManagedUpdates(input)).rejects.toBeDefined();
		expect(await fidelityState()).toEqual(before);
	});
	test("fidelity preserves faithful text/null and replay precedes current decoding", async () => {
		for (const note of ["", "東京 🦉", null]) {
			const input = await fixture();
			const intent = { ...input, expectedVersion: "1", patch: { note } };
			const first = await authority.forScope(scope).withManagedUpdate(intent);
			expect(first.status).toBe("committed");
			expect(
				(await executor.query("SELECT note FROM document WHERE id=?", [input.resource.id])).rows[0]
					?.note,
			).toBe(note);
			await executor.query("UPDATE document SET note=CAST(X'FF' AS TEXT) WHERE id=?", [
				input.resource.id,
			]);
			const before = await fidelityState();
			expect(await authority.forScope(scope).withManagedUpdate(intent)).toEqual({
				status: "replayed",
				receipt: first.receipt,
			});
			expect(await fidelityState()).toEqual(before);
		}
	});
	test("fidelity retains faithfully decoded embedded NUL while refusing truncated libSQL text", async () => {
		const input = await fixture();
		await executor.query("UPDATE document SET note='a'||char(0)||'b' WHERE id=?", [
			input.resource.id,
		]);
		const before = await fidelityState();
		const operation = authority
			.forScope(scope)
			.withManagedUpdate({ ...input, expectedVersion: "1", patch: { title: "after" } });
		if (driver !== "libsql") {
			expect((await operation).status).toBe("committed");
			expect(
				(
					await executor.query("SELECT hex(note) AS bytes FROM document WHERE id=?", [
						input.resource.id,
					])
				).rows[0]?.bytes,
			).toBe("610062");
		} else {
			await expect(operation).rejects.toBeDefined();
			expect(await fidelityState()).toEqual(before);
		}
	});
	test("fidelity post-state decoding failure rolls back generated write", async () => {
		const input = await fixture();
		const before = await fidelityState();
		// SQLite stores the requested bytes exactly; the local libSQL decoder cannot represent the result.
		const operation = authority
			.forScope(scope)
			.withManagedUpdate({ ...input, expectedVersion: "1", patch: { note: "a\u0000b" } });
		if (driver !== "libsql") expect((await operation).status).toBe("committed");
		else {
			await expect(operation).rejects.toBeDefined();
			expect(await fidelityState()).toEqual(before);
		}
	});
	test("F1: a lost acknowledgement of the PRELIMINARY flat read retries only that read; the callback runs once and the write commits v1", async () => {
		const intent = await fixture();
		const before = preliminaryCommits;
		losePreliminaryAcknowledgement = true;
		let calls = 0;
		try {
			const result = await authority
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					calls += 1;
					return update(guard);
				});
			expect(losePreliminaryAcknowledgement).toBe(false);
			expect(result.status).toBe("committed");
			expect(result.receipt.metadata.schemaVersion).toBe(1);
			expect(calls).toBe(1);
			// The read whose acknowledgement was lost, then its single permitted retry.
			expect(preliminaryCommits - before).toBe(2);
			expect(await authority.forScope(scope).lookupReceipt(intent)).toEqual(result.receipt);
		} finally {
			losePreliminaryAcknowledgement = false;
		}
	});
	// Last in this driver's block on purpose: it enrolls the shared tenant.
	test("R6: an enrolled tenant refuses protected writes before the callback, with no effect", async () => {
		const intent = await fixture();
		// A receipt committed while the tenant is still flat (v1 on the flat route).
		const historic = await fixture();
		const committed = await authority.forScope(scope).withAuthorizedTransaction(historic, update);
		expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 1 });
		await withImmediateRetry(executor, (tx) =>
			enrollHierarchyTenant(
				sqliteHierarchySession(tx, hierarchyControlTables()),
				hierarchyTypeGraph({
					tenant_admin: { actions: ["root_create"] },
					folder: { actions: ["read"], recursive: true },
				}),
				{
					tenantId: "tenant",
					authorityEpoch: "test-epoch",
					configurationGeneration: "config-1",
					policyGeneration: "1",
					tenantRolesRevision: "0",
					enrolledTypes: ["folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				},
				testDoubleEnrollmentPolicy(hierarchyControlTables().profileId, "1"),
			),
		);
		let called = false;
		const attempt = () =>
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				called = true;
				return update(guard);
			});
		// C2-R1: this adapter has no private C2 port (no inherited read configuration), so EVERY
		// enrolled route — building, inheriting or not — refuses `enrolled` before any journal
		// lookup, R, callback or effect; never the legacy flat path.
		await expect(attempt()).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		// No receipt disclosure: the flat-era receipt is neither looked up nor replayed.
		await expect(authority.forScope(scope).lookupReceipt(historic)).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(historic, async () => {
				called = true;
				return { version: "3" };
			}),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
		// Admission state set directly (activation itself is covered by its own suite): an active
		// tenant where the protected type inherits refuses the closed first-slice code …
		const admission = `main.${hierarchyControlTables().admission}`;
		await executor.query(
			`UPDATE ${admission} SET state = 'active', inheriting_types = ? WHERE tenant_id = 'tenant'`,
			[JSON.stringify([intent.resource.type])],
		);
		await expect(attempt()).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		// … and a non-inheriting type stays unavailable (no flat fallback, no caller chain).
		await executor.query(
			`UPDATE ${admission} SET inheriting_types = '["folder"]' WHERE tenant_id = 'tenant'`,
		);
		await expect(attempt()).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		expect(called).toBe(false);
		// r16: explicit no-effect / no-J proof. The C2 current gate refuses the receipt lookup
		// `enrolled` BEFORE any journal read, so it is asserted as that typed refusal (never
		// `undefined`), and the journal is read directly.
		expect(
			(await executor.query("SELECT title,version FROM document WHERE id=?", [intent.resource.id]))
				.rows[0],
		).toEqual({ title: "before", version: "1" });
		await expect(authority.forScope(scope).lookupReceipt(intent)).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		expect(
			(
				await executor.query(
					"SELECT count(*) AS n FROM main.protected_receipt_v1 WHERE idempotency_key=?",
					[intent.idempotencyKey],
				)
			).rows[0],
		).toEqual({ n: 0 });
	});
});

test("Protected local libSQL rejects in-memory databases before business work while Bun permits them", async () => {
	const libsql = createLibsqlExecutor(() => createClient({ url: ":memory:" }));
	const bun = createBunSqliteExecutor(":memory:");
	try {
		let calls = 0;
		await expect(
			libsql.transaction({ behavior: "immediate" }, async (tx) => {
				assertProtectedExecutorDatabase(libsql, (await tx.query("PRAGMA database_list")).rows);
				calls++;
				await tx.query("CREATE TABLE must_not_exist(value INTEGER)");
			}),
		).rejects.toThrow("file-backed main database");
		expect(calls).toBe(0);
		await expect(libsql.query("SELECT 1")).rejects.toMatchObject({
			code: "SQLITE_EXECUTOR_RETIRED",
		});
		expect(() => assertProtectedExecutorDatabase(libsql, [{ name: "main", file: "" }])).toThrow(
			"file-backed main database",
		);
		await bun.transaction({ behavior: "immediate" }, async (tx) => {
			assertProtectedExecutorDatabase(bun, (await tx.query("PRAGMA database_list")).rows);
			await tx.query("CREATE TABLE retained(value INTEGER)");
		});
		await bun.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO retained VALUES(1)");
		});
		expect((await bun.query("SELECT value FROM retained")).rows).toEqual([{ value: 1 }]);
	} finally {
		await libsql.close();
		await bun.close();
	}
});

// ---------------------------------------------------------------------------------------------
// C2 (enrolled protected writes), every supported
// SQLite driver: ACTIVE-ENROLLED NON-INHERITING raw callback and ONE managed update. Each case
// builds its own database: a genuine C1 control activation (enroll → inventory → activate), the
// command-created chain workspace w1 → folder f1 → document d1 (owner alice), and a protected
// adapter whose GENERIC identity resolver is hostile. `document` is made non-inheriting by a
// test-owned admission update. Inherited scopes, delegation and enrolled delete/move/batch stay
// refused (their later extension remains mandatory).
// ---------------------------------------------------------------------------------------------

type C2Driver = "bun" | "libsql" | "worker";
const C2_TENANT = "t1";
/** C2-R4 flat control: a tenant with no hierarchy state at all. */
const C2_FLAT_TENANT = "t2";
const C2_EPOCH = "epoch-1";
const C2_TYPES = ["workspace", "folder", "document"] as const;
const c2User = (id: string) => ({ type: "user", id });
const c2Ref = (type: string, id: string) => ({ type, id });
const c2Structural = ["read", "manage", "create", "add", "remove", "delete", "move"];
const c2ControlTables = hierarchyControlTables();
const c2Policy = definePolicy({
	version: "c2-1",
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "adopt", "enroll", "activate", "release", "repair"],
		},
		workspace: { actions: c2Structural },
		folder: { parent: "workspace", actions: c2Structural },
		document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		tenant_operator: {
			scope: "tenant_admin",
			rules: [{ effect: "allow", permission: "tenant_admin:*" }],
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
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
} as never);
/**
 * A later policy whose CONTENT differs (PG `policy2` parity, r14): an unused `folder_auditor` role
 * changes the canonical policy digest without touching Alice's `document_owner` / `document:manage`
 * route, so an enrolled admission's policy identity no longer matches it.
 */
const c2Policy2 = definePolicy({
	...(c2Policy as unknown as Record<string, unknown>),
	version: "c2-2",
	roles: {
		...(c2Policy as unknown as { roles: Record<string, unknown> }).roles,
		folder_auditor: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
} as never);
const c2CommandMap = {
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
/** The protected `update` action (owner role `document_owner` grants `document:manage`). */
const c2Config = (type: string, adapter: unknown) => ({
	adapter,
	memberRoles: { viewer: `${type}_viewer` },
	ownershipRole: `${type}_owner`,
	actions: { read: `${type}:read`, update: `${type}:manage` },
	management: {
		members: `${type}:manage`,
		invitations: `${type}:manage`,
		ownership: `${type}:manage`,
	},
});
const c2Descriptor = (type: string) => ({
	resourceType: type,
	table: type,
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: type,
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type, id: String(row.id) }, c2Ancestors(type, row), {
			title: String(row.title),
		}),
});
/**
 * r10: the fixture's ACTUAL application chain workspace/w1 → folder/f1 → document/d1, nearest
 * first. A folder or document row without a string `parent_id` fails closed (no invented parent).
 */
function c2Ancestors(type: string, row: Readonly<Record<string, unknown>>) {
	if (type === "workspace") return [];
	if (typeof row.parent_id !== "string")
		throw new TypeError(`C2 fixture: ${type} row without a string parent_id`);
	if (type === "folder") return [{ type: "workspace", id: row.parent_id }];
	if (type === "document")
		return [
			{ type: "folder", id: row.parent_id },
			{ type: "workspace", id: "w1" },
		];
	throw new TypeError(`C2 fixture: unexpected resource type ${type}`);
}

async function c2Publish(
	store: ReturnType<typeof createSqlitePolicyStore>,
	policy: typeof c2Policy = c2Policy,
) {
	const digest = policyDigest(policy);
	const at = new Date();
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(policy),
			createdAt: at,
			createdBy: c2User("op"),
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor: c2User("op"),
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: c2User("op"),
		audit: {
			id: crypto.randomUUID(),
			action: "policy.activated",
			digest,
			actor: c2User("op"),
			occurredAt: at,
		},
	});
}

/** TEST-ONLY statement trace of one protected connection (C1 control-suite pattern). */
interface C2Trace {
	readonly statements: string[];
	hook: ((sql: string) => void) | undefined;
	/**
	 * TEST-ONLY race gate (libSQL, worker): runs once, asynchronously, immediately before this
	 * connection's next `BEGIN IMMEDIATE`, which waits for it. (bun:sqlite statements are
	 * synchronous: its race is sequenced through the executor's own connection queue instead.)
	 */
	beforeWrite: (() => Promise<void>) | undefined;
	/**
	 * TEST-ONLY result seam (every driver): sees, and may mutate, the rows of each statement's
	 * result before the executor decodes them (C2-R6 value capture, re-resolve mismatch).
	 */
	results: ((sql: string, rows: Record<string, unknown>[]) => void) | undefined;
	/**
	 * TEST-ONLY worker protocol reply (G2): when it returns a reply for a `tx-query`, that request
	 * is NOT sent to the worker; the reply is delivered through the host's normal `message` event.
	 */
	workerReply: ((sql: string) => Record<string, unknown> | undefined) | undefined;
}

/** Compile-time pin: guard metadata stays v1|v2. Receipt metadata is the v1|v2|v3 union. */
type C2Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const c2GuardMetadataUnion: C2Equal<
	ProtectedUpdateGuard["metadata"],
	AuthorizationDecisionMetadata | HierarchyAuthorizationDecisionMetadata
> = true;
const c2ReceiptMetadataUnion: C2Equal<
	MutationReceipt["metadata"],
	| AuthorizationDecisionMetadata
	| HierarchyAuthorizationDecisionMetadata
	| HierarchyBatchAuthorizationDecisionMetadata
> = true;

function c2Open(driver: C2Driver, path: string, trace: C2Trace) {
	const record = (sql: string | undefined) => {
		if (sql === undefined) return;
		trace.statements.push(sql);
		trace.hook?.(sql);
	};
	if (driver === "worker") {
		const base = portWorkerHost();
		const host: typeof base = (filename, events) => {
			const pendingSql = new Map<unknown, string>();
			const handle = base(filename, {
				...events,
				message: (data: unknown) => {
					if (typeof data === "string" && trace.results) {
						const parsed = JSON.parse(data) as {
							id?: unknown;
							ok?: boolean;
							columns?: unknown;
							rows?: unknown;
						};
						const sql = pendingSql.get(parsed.id);
						pendingSql.delete(parsed.id);
						/**
						 * r6 (test host only): a successful reply carries `columns: string[]` and positional
						 * wire `rows: unknown[][]`. Only a validated shape (string, distinct columns; every row
						 * an array of exactly that length) is zipped to objects for the seam, then every row is
						 * rebuilt positionally in the original column order from the possibly mutated objects.
						 * Unchanged fields keep their original wire value (tagged integers/bytes included);
						 * any other shape is forwarded unchanged. The normal decoder still decodes the reply.
						 */
						const columns = parsed.columns;
						const rows = parsed.rows;
						if (
							sql !== undefined &&
							parsed.ok === true &&
							Array.isArray(columns) &&
							columns.every((column) => typeof column === "string") &&
							new Set(columns).size === columns.length &&
							Array.isArray(rows) &&
							rows.every((row) => Array.isArray(row) && row.length === columns.length)
						) {
							const names = columns as string[];
							const wire = rows as unknown[][];
							const objects = wire.map((row) =>
								Object.fromEntries(names.map((name, index) => [name, row[index]])),
							);
							trace.results(sql, objects);
							parsed.rows = wire.map((row, rowIndex) =>
								names.map((name, index) => {
									const value = objects[rowIndex]?.[name];
									return Object.is(value, row[index]) ? row[index] : value;
								}),
							);
							events.message(JSON.stringify(parsed));
							return;
						}
					}
					events.message(data);
				},
			});
			return {
				...handle,
				post: (message) => {
					let request: { id?: unknown; op?: string; mode?: string; sql?: string } = {};
					try {
						request = JSON.parse(String(message)) as typeof request;
					} catch {
						request = {};
					}
					if (
						(request.op === "tx-query" || request.op === "query") &&
						typeof request.sql === "string"
					) {
						const reply = request.op === "tx-query" ? trace.workerReply?.(request.sql) : undefined;
						if (reply) {
							// A normal worker protocol answer for THIS request id; the worker never runs it.
							record(request.sql);
							const id = request.id;
							setTimeout(() => events.message(JSON.stringify({ id, ...reply })), 0);
							return;
						}
						pendingSql.set(request.id, request.sql);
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
					const gate = sql === "BEGIN IMMEDIATE" ? trace.beforeWrite : undefined;
					if (gate) {
						trace.beforeWrite = undefined;
						void gate().finally(() => {
							record(sql);
							handle.post(message);
						});
						return;
					}
					record(sql);
					handle.post(message);
				},
			};
		};
		// One connection: the protected connection PRAGMAs below apply to every protected run.
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: path, maxConnections: 1 },
			host,
		);
		return {
			executor: executor as ParameterizedSqliteExecutor,
			close: async () => executor.close(),
		};
	}
	if (driver === "bun") {
		// Fault injection: the trace records and rewrites statements through a handle the test
		// keeps (see retained-handle.mjs).
		const database = new Database(path);
		const prepare = database.prepare.bind(database);
		(database as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
			record(sql);
			const statement = prepare(sql) as ReturnType<typeof database.prepare>;
			return {
				get columnNames() {
					return statement.columnNames;
				},
				all(...values: never[]) {
					const rows = statement.all(...values) as Record<string, unknown>[];
					trace.results?.(sql, rows);
					return rows;
				},
				run(...values: never[]) {
					return statement.run(...values);
				},
				finalize() {
					statement.finalize();
				},
			};
		};
		return {
			executor: createBunSqliteExecutor(() =>
				retainedHandleForFaultInjection(database),
			) as ParameterizedSqliteExecutor,
			close: async () => database.close(),
		};
	}
	const client = createClient({ url: `file:${path}` });
	const transaction = client.transaction.bind(client);
	(client as unknown as { transaction: (mode: never) => Promise<unknown> }).transaction = async (
		mode: never,
	) => {
		if (mode === "write" && trace.beforeWrite) {
			const gate = trace.beforeWrite;
			trace.beforeWrite = undefined;
			await gate();
		}
		record(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
		const tx = (await transaction(mode)) as unknown as Record<
			string,
			(...args: never[]) => unknown
		>;
		let ended = false;
		const end = (sql: "COMMIT" | "ROLLBACK") => {
			if (ended) return;
			ended = true;
			record(sql);
		};
		const execute = tx.execute?.bind(tx);
		const commit = tx.commit?.bind(tx);
		const rollback = tx.rollback?.bind(tx);
		const close = tx.close?.bind(tx);
		Object.assign(tx, {
			execute: async (statement: { sql?: string } | string) => {
				const sql = typeof statement === "string" ? statement : statement?.sql;
				record(sql);
				const result = (await execute?.(statement as never)) as
					| { columns: string[]; rows: unknown[][]; rowsAffected: number }
					| undefined;
				if (!result || !trace.results || typeof sql !== "string" || result.columns.length === 0)
					return result;
				const rows = result.rows.map((row) =>
					Object.fromEntries(result.columns.map((column, index) => [column, row[index]])),
				);
				trace.results(sql, rows);
				return {
					...result,
					rows: rows.map((row) => result.columns.map((column) => row[column])),
				};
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
	const executor = createLibsqlExecutor(() => client);
	return {
		executor: executor as ParameterizedSqliteExecutor,
		close: () => executor.close(),
	};
}

async function c2EnrolledFixture(driver: C2Driver) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-c2-protected-"));
	const path = join(directory, "c2.sqlite");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	for (const type of [...C2_TYPES, "tenant_admin"])
		db.run(`CREATE TABLE ${type} (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL,
  incarnation TEXT NOT NULL DEFAULT '1', title TEXT NOT NULL DEFAULT '', parent_id TEXT,
  PRIMARY KEY (workspace_id, id))`);
	for (const type of C2_TYPES)
		for (const migration of createResourceSharingMigrations(c2Descriptor(type)))
			db.run(migration.sql);
	db.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	/** One independently opened protected connection to the fixture file. */
	const connect = async () => {
		const trace: C2Trace = {
			statements: [],
			hook: undefined,
			beforeWrite: undefined,
			results: undefined,
			workerReply: undefined,
		};
		const connection = c2Open(driver, path, trace);
		for (const pragma of [
			"PRAGMA foreign_keys=ON",
			"PRAGMA synchronous=FULL",
			"PRAGMA busy_timeout=0",
		])
			await connection.executor.query(pragma);
		return { trace, connection, executor: connection.executor };
	};
	const main = await connect();
	const executor = main.executor;
	const trace = main.trace;
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [c2ControlTables.prefix],
	});
	await applyProtectedWriteMigrations(executor, { tablePrefix: "c2p" });
	const store = createSqlitePolicyStore({ executor });
	expect(await c2Publish(store)).toMatchObject({ status: "activated" });
	const bootstrap = createSqliteBootstrapIntegrity({
		controlPrefix: c2ControlTables.prefix,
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
	const setIdentity = (
		tenantId: string,
		id: string,
		/** `[role, scopeType, scopeId, appliesTo?]`; `appliesTo` defaults to `"self"` (r10, PG r8 parity). */
		assignments: readonly (readonly [string, string, string, ("self" | "descendants")?])[],
	) =>
		db.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, 1, 1, ?, '[]', '{}', NULL)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET revision = identity_projection.revision + 1,
  assignments = excluded.assignments`,
			[
				tenantId,
				id,
				JSON.stringify(
					assignments.map(([role, type, scopeId, appliesTo = "self"]) => ({
						subject: c2User(id),
						role,
						scope: { resource: c2Ref(type, scopeId), appliesTo },
					})),
				),
			],
		);
	setIdentity(C2_TENANT, "alice", [
		["tenant_operator", "tenant_admin", "admin"],
		// PG r8 parity: the workspace grant is descendant-scoped so `space_admin` reaches the
		// folder/document hierarchy (creating d1 under f1); the tenant-operator grant stays self.
		["space_admin", "workspace", "w1", "descendants"],
	]);
	setIdentity(C2_TENANT, "bob", []);
	// The flat tenant's baseline identity has NO local assignments (the owner row authorizes the
	// legacy flat path). PG r9 parity: the held route transitions install t2's self-scoped operator
	// only inside their own write window, before public enrollment.
	setIdentity(C2_FLAT_TENANT, "alice", []);
	db.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[C2_TENANT],
	);
	// PG r7 parity: t2's ordinary application bootstrap row (not a hierarchy route mark).
	db.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[C2_FLAT_TENANT],
	);
	const generation = hierarchyCommandConfigurationGeneration(
		"config-1",
		bindHierarchyCommandConfiguration(
			c2Policy,
			Object.fromEntries(C2_TYPES.map((type) => [type, c2Config(type, {})])) as never,
			c2CommandMap as never,
		),
	);
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	/** One deployment on `on`: adapters, Sharing and its policy store; `port` binds C2 reads. */
	/**
	 * The GENERIC adapter fences of the ported deployments count their calls: the enrolled route
	 * must use only the bound issuer's own fences (F5 fresh-authorization proof).
	 */
	let genericFenceCalls = 0;
	const countingFences = {
		lockEligibleSubjects: (async (input: never) => {
			genericFenceCalls += 1;
			return projection.lockEligibleSubjects(input);
		}) as typeof projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: (async (input: never) => {
			genericFenceCalls += 1;
			return projection.revalidateAuthorizationFacts(input);
		}) as typeof projection.revalidateAuthorizationFacts,
	};
	const deploy = async (on: ParameterizedSqliteExecutor, port: boolean) => {
		const adapters = Object.fromEntries(
			C2_TYPES.map((type) => {
				const created = createSqliteSharingAdapter({
					executor: on,
					resource: c2Descriptor(type),
					fencePolicy: createSqlitePolicyFence(),
					lockEligibleSubjects: port
						? countingFences.lockEligibleSubjects
						: projection.lockEligibleSubjects,
					revalidateAuthorizationFacts: port
						? countingFences.revalidateAuthorizationFacts
						: projection.revalidateAuthorizationFacts,
				});
				if (port)
					configureSqliteAdapterHierarchyReads(created, {
						authorityEpoch: C2_EPOCH,
						configurationGeneration: generation,
						identity: projection.identity,
						fences: projection,
						bootstrap,
					});
				return [type, created];
			}),
		) as Record<(typeof C2_TYPES)[number], ReturnType<typeof createSqliteSharingAdapter>>;
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: c2Policy,
				resources: Object.fromEntries(
					C2_TYPES.map((type) => [type, c2Config(type, adapters[type])]),
				) as never,
			}),
			identity: {
				async resolvePrincipal() {
					throw new Error("remote directory unavailable");
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
			policyStore: on === executor ? store : createSqlitePolicyStore({ executor: on }),
		});
		return { adapters, sharing };
	};
	const primary = await deploy(executor, true);
	const control = createSqliteHierarchyControl({
		sharing: primary.sharing,
		policy: c2Policy,
		commands: c2CommandMap,
		bootstrap,
		authorityEpoch: C2_EPOCH,
		configurationGeneration: generation,
	} as never);
	const operations = sqliteHierarchyControlOperations(control);
	if (!operations) throw new Error("missing control operations");
	const as = (id: string) => control.forTenant({ tenantId: C2_TENANT, actor: c2User(id) });
	expect(await as("alice").enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
		status: "enrolled",
	});
	expect(await operations.runInventoryBatch(C2_TENANT)).toEqual({ status: "complete" });
	expect(await as("alice").activate({ idempotencyKey: "activate-1" })).toMatchObject({
		status: "activated",
	});
	const create = async (type: string, id: string, parent: { type: string; id: string } | null) =>
		expect(
			await as("alice").structure.create({
				resource: c2Ref(type, id),
				parent,
				occurredAt: new Date(),
				createResource: async (tx) => {
					await tx.query(
						`INSERT INTO ${type} (workspace_id, id, version, title, parent_id) VALUES (?, ?, 'v1', 'before', ?)`,
						[C2_TENANT, id, parent?.id ?? null],
					);
					return "applied";
				},
			}),
		).toMatchObject({ status: "applied" });
	await create("workspace", "w1", null);
	await create("folder", "f1", c2Ref("workspace", "w1"));
	await create("folder", "f2", c2Ref("workspace", "w1"));
	await create("document", "d1", c2Ref("folder", "f1"));
	const setInheriting = (types: readonly string[]) =>
		db.run(
			`UPDATE main."${c2ControlTables.admission}" SET inheriting_types = ? WHERE tenant_id = ?`,
			[JSON.stringify(types), C2_TENANT],
		);
	// Test-owned admission state: `document` is enrolled but NOT inheriting (the C2 slice).
	setInheriting(["folder", "workspace"]);
	const documentTables = sharingTables(c2Descriptor("document"));
	const folderTables = sharingTables(c2Descriptor("folder"));
	// The FLAT tenant t2: a document owned by alice, written directly (no hierarchy state), under its
	// ORDINARY application parents workspace w1 → folder f1 (r10). Application lineage is not
	// enrollment: no Sharing owner/member row is added for either ancestor.
	db.run(
		"INSERT INTO workspace (workspace_id, id, version, title, parent_id) VALUES (?, 'w1', 'v1', 'before', NULL)",
		[C2_FLAT_TENANT],
	);
	db.run(
		"INSERT INTO folder (workspace_id, id, version, title, parent_id) VALUES (?, 'f1', 'v1', 'before', 'w1')",
		[C2_FLAT_TENANT],
	);
	db.run(
		"INSERT INTO document (workspace_id, id, version, title, parent_id) VALUES (?, 'd1', 'v1', 'before', 'f1')",
		[C2_FLAT_TENANT],
	);
	db.run(
		`INSERT INTO ${documentTables.owner} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES (?, 'd1', 'user', 'alice', ?, 'user', 'alice', ?)`,
		[C2_FLAT_TENANT, Date.now(), crypto.randomUUID()],
	);
	let genericCalls = 0;
	const hostile = {
		async resolvePrincipalInTransaction(): Promise<never> {
			genericCalls += 1;
			throw new Error("the generic identity resolver must never run on the enrolled route");
		},
	};
	const managed = {
		target: {
			schema: "main",
			table: "document",
			userColumns: [
				"workspace_id",
				"id",
				"version",
				"incarnation",
				"title",
				"parent_id",
				"rolebook_sharing_revision",
			],
		},
		fields: [{ field: "title", column: "title", codec: "text" as const }],
	};
	const managedMove = {
		parentIdColumn: "parent_id",
		parent: {
			resourceType: "folder",
			schema: "main",
			table: "folder",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
			userColumns: ["workspace_id", "id", "version", "incarnation", "title", "parent_id"],
			fields: [],
		},
		sourceAction: "remove",
		destinationAction: "add",
	};
	const makeAuthority = (
		deployment: {
			readonly adapters: typeof primary.adapters;
			readonly sharing: typeof primary.sharing;
		},
		options: {
			readonly generic?: boolean;
			readonly authorityEpoch?: string;
			readonly maxLifetimeMs?: number;
		} = {},
	) =>
		createSqliteProtectedWriteAdapter({
			adapter: deployment.adapters.document,
			sharing: deployment.sharing,
			identity: options.generic ? projection.identity : hostile,
			environmentId: "c2",
			authorityEpoch: options.authorityEpoch ?? C2_EPOCH,
			journalPrefix: "c2p",
			...(options.maxLifetimeMs !== undefined ? { maxLifetimeMs: options.maxLifetimeMs } : {}),
			managed,
			managedMove,
		});
	const authority = makeAuthority(primary);
	/** The PORTLESS protected adapter: real generic identity (flat route), no C2 port. */
	const portlessAuthority = makeAuthority(await deploy(executor, false), { generic: true });
	/**
	 * C2-R3: an INDEPENDENT protected writer — its own connection to the same file, its own
	 * adapters, Sharing, policy store and protected adapter — for the genuine same-key race.
	 */
	const second = await connect();
	const secondary = await deploy(second.executor, true);
	const competitor = makeAuthority(secondary);
	/**
	 * r10: the real C1 control on the INDEPENDENT connection, for a held route transition inside the
	 * write window (the protected writer's own connection is held there; bun queues it).
	 */
	const secondControl = createSqliteHierarchyControl({
		sharing: secondary.sharing,
		policy: c2Policy,
		commands: c2CommandMap,
		bootstrap,
		authorityEpoch: C2_EPOCH,
		configurationGeneration: generation,
	} as never);
	const secondOperations = sqliteHierarchyControlOperations(secondControl);
	if (!secondOperations) throw new Error("missing control operations");
	const incarnation = (tenantId = C2_TENANT) =>
		String(
			(
				db
					.query(
						`SELECT incarnation_id FROM ${documentTables.owner} WHERE tenant_id = ? AND resource_id = 'd1'`,
					)
					.get(tenantId) as { incarnation_id?: unknown } | null
			)?.incarnation_id,
		);
	const intent = async (overrides: Record<string, unknown> = {}, tenantId = C2_TENANT) => ({
		resource: c2Ref("document", "d1"),
		action: "update",
		incarnationId: incarnation(tenantId),
		idempotencyKey: crypto.randomUUID(),
		payload: { title: "after" },
		postVersion: "v2",
		...overrides,
	});
	const document = (tenantId = C2_TENANT) =>
		db
			.query("SELECT version, title FROM document WHERE workspace_id = ? AND id = 'd1'")
			.all(tenantId);
	const update = async (guard: ProtectedUpdateGuard) => {
		await guard.executor.query(
			"UPDATE document SET version = 'v2', title = 'after' WHERE workspace_id = ? AND id = ? AND version = ?",
			[C2_TENANT, guard.resource.ref.id, guard.resourceVersion],
		);
		return { version: "v2" };
	};
	const resetDocument = () =>
		db.run(
			"UPDATE document SET version = 'v1', title = 'before' WHERE workspace_id = ? AND id = 'd1'",
			[C2_TENANT],
		);
	const journalRows = (tenantId = C2_TENANT) =>
		db
			.query(
				"SELECT idempotency_key, operation, scope_id, metadata FROM c2p_receipt_v1 WHERE scope_id = ?",
			)
			.all(tenantId) as { idempotency_key: string; scope_id: string; metadata: string }[];
	const quarantine = () =>
		db.run(
			`UPDATE main."${c2ControlTables.admission}" SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row', quarantine_type = 'document', quarantine_id = 'd1' WHERE tenant_id = ?`,
			[C2_TENANT],
		);
	/** A live membership row of `subject` on d1 expiring at `expiresAt` (epoch ms or null). */
	const addMembership = (subject: string, expiresAt: number | null) =>
		db.run(
			`INSERT INTO ${documentTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, 'd1', 'user', ?, 'viewer', ?, 'user', 'alice', ?)`,
			[C2_TENANT, subject, Date.now(), expiresAt],
		);
	/**
	 * C2-R3 sequencing: `start` begins the first writer; `action` (the independent competitor and
	 * any state change) runs strictly AFTER its preliminary read and BEFORE its write transaction.
	 * bun:sqlite: a deferred transaction queued on the first writer's own connection right after
	 * the synchronously queued preliminary read (the executor serializes the connection); libSQL and
	 * the worker: the connection's `BEGIN IMMEDIATE` waits for `action`.
	 */
	const race = async <T>(start: () => Promise<T>, action: () => Promise<void>) => {
		if (driver !== "bun") {
			trace.beforeWrite = action;
			return start();
		}
		const pending = start();
		const barrier = executor.transaction({ behavior: "deferred" }, () => action());
		const [result, gate] = await Promise.allSettled([pending, barrier]);
		if (gate.status === "rejected") throw gate.reason;
		if (result.status === "rejected") throw result.reason;
		return result.value;
	};
	const mark = () => trace.statements.length;
	const since = (at: number) => trace.statements.slice(at).map((sql) => sql.trim());
	const isLookup = (sql: string) => sql.startsWith("SELECT operation, payload_digest, receipt_id");
	/**
	 * F4: the target-existence query, identified structurally (quoted or bare identifiers):
	 * `SELECT 1 FROM <document table> WHERE <tenant column>=? AND <id column>=?`.
	 */
	const isTargetProbe = (sql: string) =>
		/^SELECT 1 FROM\s+("main"\.)?"?document"?\s+WHERE\s+"?workspace_id"?\s*=\s*\?\s+AND\s+"?id"?\s*=\s*\?$/.test(
			sql,
		);
	const isRouteProbe = (sql: string) => sql.includes("AS enrolled");
	const isClock = (sql: string) => sql.includes("AS now_ms");
	/**
	 * Arms the result seam: after the write clock (`… AS now_ms`), each result of a statement
	 * matching `match` — skipping the first `skip` — has every row passed to `mutate`. `observe`, when
	 * given, sees every post-clock statement with a copy of its UNMODIFIED rows before `match` runs.
	 */
	let resultSeamFired = 0;
	const armResultSeam = (seam: {
		readonly skip?: number;
		readonly observe?: (sql: string, rows: readonly Record<string, unknown>[]) => void;
		readonly match: (sql: string) => boolean;
		readonly mutate: (row: Record<string, unknown>) => void;
	}) => {
		let clockSeen = false;
		let skip = seam.skip ?? 0;
		resultSeamFired = 0;
		trace.results = (sql, rows) => {
			if (!clockSeen) {
				if (isClock(sql)) clockSeen = true;
				return;
			}
			seam.observe?.(
				sql,
				rows.map((row) => ({ ...row })),
			);
			if (!seam.match(sql)) return;
			if (skip > 0) {
				skip -= 1;
				return;
			}
			for (const row of rows) seam.mutate(row);
			resultSeamFired += 1;
		};
	};
	/** C2-R6: the actual `now_ms` results, with the trace position each was observed at. */
	const clockReadings: { readonly at: number; readonly value: unknown }[] = [];
	const captureClock = () => {
		clockReadings.length = 0;
		trace.results = (sql, rows) => {
			if (isClock(sql))
				clockReadings.push({ at: trace.statements.length - 1, value: rows[0]?.now_ms });
		};
	};
	/** The writer barrier row of a tenant (sticky enrollment mark when `lifecycle` is set). */
	const markBarrier = (tenantId: string, lifecycle: number | null) =>
		db.run(
			`INSERT INTO main."${c2ControlTables.barrier}" (tenant_id, revision, enrollment_lifecycle) VALUES (?, 1, ?)
	ON CONFLICT (tenant_id) DO UPDATE SET enrollment_lifecycle = excluded.enrollment_lifecycle`,
			[tenantId, lifecycle],
		);
	const isGenericResourceRead = (sql: string) =>
		sql.startsWith("SELECT") &&
		!sql.startsWith("SELECT 1 FROM") &&
		sql.includes("document") &&
		sql.endsWith("LIMIT 1");
	const close = async () => {
		await second.connection.close();
		await main.connection.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	};
	return {
		db,
		/** The fixture database file (F3: an independent same-library libSQL writer opens it). */
		path,
		executor,
		trace,
		authority,
		portlessAuthority,
		competitor,
		makeAuthority: (options: {
			readonly authorityEpoch?: string;
			readonly maxLifetimeMs?: number;
		}) => makeAuthority(primary, options),
		scope: { tenantId: C2_TENANT, actor: c2User("alice") },
		flatScope: { tenantId: C2_FLAT_TENANT, actor: c2User("alice") },
		intent,
		document,
		update,
		resetDocument,
		journalRows,
		quarantine,
		addMembership,
		documentTables,
		folderTables,
		setInheriting,
		race,
		genericCalls: () => genericCalls,
		mark,
		since,
		isLookup,
		isTargetProbe,
		isGenericResourceRead,
		isRouteProbe,
		isClock,
		armResultSeam,
		resultSeamFired: () => resultSeamFired,
		disarmResults: () => {
			trace.results = undefined;
		},
		captureClock,
		clockReadings,
		markBarrier,
		setIdentity,
		secondControl,
		secondOperations,
		create,
		admissionTable: c2ControlTables.admission,
		genericFenceCalls: () => genericFenceCalls,
		store,
		projection,
		generation,
		bootstrap,
		close,
	};
}

async function c2Refusal(promise: Promise<unknown>) {
	return promise.then(
		() => {
			throw new Error("expected a refusal");
		},
		(error: unknown) => error,
	);
}

const c2Sleep = (milliseconds: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
/** The statement hook is synchronous and runs before the driver executes the SQL. */
const c2SleepSync = (milliseconds: number) => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

describe.each(["bun", "libsql", "worker"] as const)(
	"C2 enrolled non-inheriting protected writes (SQLite %s)",
	(driver) => {
		test("C2 callback: active enrolled non-inheriting write commits a schema-2 receipt; generic identity, eligibility lock and fact fence unused while the bound issuer resolves and fences; replay is verbatim", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				expect(c2GuardMetadataUnion && c2ReceiptMetadataUnion).toBe(true);
				const intent = await f.intent();
				let guardMetadata: ProtectedUpdateGuard["metadata"] | undefined;
				const fencesBefore = f.genericFenceCalls();
				const at = f.mark();
				const first = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(intent, async (guard) => {
						guardMetadata = guard.metadata;
						return f.update(guard);
					});
				expect(first.status).toBe("committed");
				expect(f.genericCalls()).toBe(0);
				expect(f.genericFenceCalls()).toBe(fencesBefore);
				// The bound issuer resolved and fenced the actor inside the write, after R.
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				const target = statements.findIndex((sql, i) => i > write && f.isTargetProbe(sql));
				expect(target).toBeGreaterThan(write);
				expect(
					statements.slice(target).filter((sql) => sql.includes("identity_projection")).length,
				).toBeGreaterThanOrEqual(2);
				const metadata = first.receipt.metadata as HierarchyAuthorizationDecisionMetadata;
				expect(metadata).toMatchObject({
					schemaVersion: 2,
					scopeId: C2_TENANT,
					authorityEpoch: C2_EPOCH,
				});
				expect(metadata.hierarchy.links.map((link) => [link.type, link.id])).toEqual([
					["document", "d1"],
					["folder", "f1"],
					["workspace", "w1"],
				]);
				expect(captureHierarchyDecisionMetadata(metadata)).toEqual(metadata);
				expect(guardMetadata?.schemaVersion).toBe(2);
				expect(guardMetadata).toEqual(metadata);
				expect(f.document()).toEqual([{ version: "v2", title: "after" }]);
				expect(JSON.parse(f.journalRows()[0]?.metadata ?? "{}")).toMatchObject({
					schemaVersion: 2,
				});
				let replayCalled = false;
				expect(
					await f.authority.forScope(f.scope).withAuthorizedTransaction(intent, async () => {
						replayCalled = true;
						return { version: "v3" };
					}),
				).toEqual({ status: "replayed", receipt: first.receipt });
				expect(replayCalled).toBe(false);
				expect(await f.authority.forScope(f.scope).lookupReceipt(intent)).toEqual(first.receipt);
				expect(f.genericCalls()).toBe(0);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 managed single update: enrolled non-inheriting update commits schema 2 and replays verbatim", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const { payload: _payload, ...base } = await f.intent();
				const input = { ...base, expectedVersion: "v1", patch: { title: "managed" } };
				const first = await f.authority.forScope(f.scope).withManagedUpdate(input);
				expect(first.status).toBe("committed");
				expect(first.receipt.metadata).toMatchObject({ schemaVersion: 2, scopeId: C2_TENANT });
				expect(f.document()).toEqual([{ version: "v2", title: "managed" }]);
				expect(await f.authority.forScope(f.scope).withManagedUpdate(input)).toEqual({
					status: "replayed",
					receipt: first.receipt,
				});
				expect(await f.authority.forScope(f.scope).lookupManagedReceipt(input)).toEqual(
					first.receipt,
				);
				expect(f.genericCalls()).toBe(0);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R2 managed-row fidelity: the enrolled managed update evaluates the managed-load row with no second generic resource read", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const { payload: _payload, ...base } = await f.intent();
				const at = f.mark();
				expect(
					(
						await f.authority
							.forScope(f.scope)
							.withManagedUpdate({ ...base, expectedVersion: "v1", patch: { title: "managed" } })
					).status,
				).toBe("committed");
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				expect(write).toBeGreaterThan(-1);
				expect(statements.slice(write).some(f.isGenericResourceRead)).toBe(false);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 denial and rollback: a denied callback, a denied managed update, a failing callback and a postcondition failure leave no effect and no J", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const bob = f.authority.forScope({ tenantId: C2_TENANT, actor: c2User("bob") });
				await expect(
					bob.withAuthorizedTransaction(await f.intent(), f.update),
				).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
				const { payload: _payload, ...base } = await f.intent();
				await expect(
					bob.withManagedUpdate({ ...base, expectedVersion: "v1", patch: { title: "denied" } }),
				).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
				await expect(
					f.authority
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), async (guard) => {
							await f.update(guard);
							throw new Error("callback failed after its effect");
						}),
				).rejects.toThrow("callback failed after its effect");
				await expect(
					f.authority
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), async () => ({ version: "v2" })),
				).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
				expect(f.genericCalls()).toBe(0);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R2 exact rows: a matching expiring membership seals; a membership, expiry or owner change by the callback fails the postcondition and rolls back", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				f.addMembership("alice", Date.now() + 3_600_000);
				expect(
					(
						await f.authority
							.forScope(f.scope)
							.withAuthorizedTransaction(await f.intent(), f.update)
					).status,
				).toBe("committed");
				f.resetDocument();
				const journalBefore = f.journalRows().length;
				for (const [name, change, values] of [
					[
						"expiry shortened by one millisecond",
						`UPDATE ${f.documentTables.member} SET expires_at = expires_at - 1 WHERE tenant_id = ? AND resource_id = 'd1' AND subject_id = 'alice'`,
						[C2_TENANT],
					],
					[
						"membership added",
						`INSERT INTO ${f.documentTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES (?, 'd1', 'user', 'bob', 'viewer', ?, 'user', 'alice')`,
						[C2_TENANT, Date.now()],
					],
					[
						"owner row changed",
						`UPDATE ${f.documentTables.owner} SET created_by_id = 'mallory' WHERE tenant_id = ? AND resource_id = 'd1'`,
						[C2_TENANT],
					],
				] as const) {
					const error = await c2Refusal(
						f.authority
							.forScope(f.scope)
							.withAuthorizedTransaction(await f.intent(), async (guard) => {
								const result = await f.update(guard);
								await guard.executor.query(change, [...values]);
								return result;
							}),
					);
					expect({ name, code: (error as { code?: unknown }).code }).toEqual({
						name,
						code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
					});
				}
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows().length).toBe(journalBefore);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R7 seal-time expiry: a membership live at evaluation that expires before the seal refuses AT the seal after the callback/effect ran, and rolls back", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				// Live at the write's read point, expired before its seal (the callback outlasts it).
				f.addMembership("alice", Date.now() + 1_500);
				const membership = () =>
					f.db
						.query(
							`SELECT role, expires_at FROM ${f.documentTables.member} WHERE tenant_id = ? AND resource_id = 'd1' AND subject_id = 'alice'`,
						)
						.all(C2_TENANT);
				const before = membership();
				let entered = false;
				let effected = false;
				const error = await c2Refusal(
					f.authority
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), async (guard) => {
							entered = true;
							const result = await f.update(guard);
							effected = true;
							await c2Sleep(2_000);
							return result;
						}),
				);
				// The refusal is the SEAL's: evaluation admitted the write and its effect ran first.
				expect(entered).toBe(true);
				expect(effected).toBe(true);
				expect(error).toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
				expect(membership()).toEqual(before);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R4 post-state: an H revision or chain-link change by the callback fails the postcondition and rolls back", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				for (const [name, change] of [
					[
						"H revision",
						`UPDATE main."${c2ControlTables.hierarchyTenant}" SET revision = revision + 1 WHERE tenant_id = ?`,
					],
					[
						"target link revision",
						`UPDATE main."${c2ControlTables.link}" SET link_revision = link_revision + 1 WHERE tenant_id = ? AND resource_id = 'd1'`,
					],
				] as const) {
					const error = await c2Refusal(
						f.authority
							.forScope(f.scope)
							.withAuthorizedTransaction(await f.intent(), async (guard) => {
								const result = await f.update(guard);
								await guard.executor.query(change, [C2_TENANT]);
								return result;
							}),
					);
					expect({ name, code: (error as { code?: unknown }).code }).toEqual({
						name,
						code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
					});
				}
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R4 typed negatives: not_enrolled and an adapter epoch mismatch refuse before R with no callback, effect or J", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				let called = false;
				const callback = async () => {
					called = true;
					return { version: "v2" };
				};
				f.db.run(
					`UPDATE main."${c2ControlTables.admission}" SET enrolled_types = '["folder","workspace"]' WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				let at = f.mark();
				await expect(
					f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "not_enrolled" });
				expect(f.since(at).some(f.isTargetProbe)).toBe(false);
				f.db.run(
					`UPDATE main."${c2ControlTables.admission}" SET enrolled_types = '["document","folder","workspace"]' WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				at = f.mark();
				await expect(
					f
						.makeAuthority({ authorityEpoch: "epoch-other" })
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), callback),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "epoch_mismatch" });
				expect(f.since(at).some(f.isTargetProbe)).toBe(false);
				expect(called).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R4 busy: SQLITE_BUSY at the in-write lookup (a statement error; on the worker a real protocol SQL reply) is typed serialization_conflict and rolls back", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				let lookups = 0;
				let entered = false;
				if (driver === "worker")
					// G2: a normal worker protocol SQL failure for exactly the second (in-write) lookup.
					f.trace.workerReply = (sql) =>
						f.isLookup(sql.trim()) && ++lookups === 2
							? {
									ok: false,
									error: {
										type: "sql",
										name: "SQLiteError",
										message: "database is locked",
										code: "SQLITE_BUSY",
									},
									inTransaction: true,
								}
							: undefined;
				else
					f.trace.hook = (sql) => {
						if (f.isLookup(sql.trim()) && ++lookups === 2) {
							f.trace.hook = undefined;
							throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
						}
					};
				await expect(
					f.authority
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), async (guard) => {
							entered = true;
							return f.update(guard);
						}),
				).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "serialization_conflict",
				});
				expect(lookups).toBe(2);
				expect(entered).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				f.trace.workerReply = undefined;
				f.trace.hook = undefined;
				await f.close();
			}
		}, 60_000);

		test("C2-R6 clock value flow: the guard and the schema-2 receipt carry exactly the captured write-clock `now_ms`, no hierarchy wall-clock query follows it, and the seal is not earlier", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				f.captureClock();
				let guardEvaluatedAt: string | undefined;
				const at = f.mark();
				const committed = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(await f.intent(), async (guard) => {
						guardEvaluatedAt = guard.metadata.evaluatedAt;
						return f.update(guard);
					});
				f.disarmResults();
				const statements = f.since(at);
				const write = at + statements.indexOf("BEGIN IMMEDIATE");
				const reading = f.clockReadings.find((entry) => entry.at > write);
				expect(reading).toBeDefined();
				const milliseconds = Number(reading?.value);
				expect(Number.isSafeInteger(milliseconds)).toBe(true);
				const captured = new Date(milliseconds).toISOString();
				expect(guardEvaluatedAt).toBe(captured);
				expect(committed.receipt.metadata.evaluatedAt).toBe(captured);
				expect(
					f.trace.statements
						.slice((reading?.at ?? 0) + 1)
						.some((sql) => sql.includes("strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at")),
				).toBe(false);
				expect(Date.parse(committed.receipt.sealedAt)).toBeGreaterThanOrEqual(milliseconds);
			} finally {
				f.disarmResults();
				await f.close();
			}
		}, 60_000);

		test("C2 write order: one-snapshot preliminary probe+gate+J, then B/A/H, no-lock gate, J, canonical R (target before bootstrap), G/T and E/I", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const at = f.mark();
				expect(
					(
						await f.authority
							.forScope(f.scope)
							.withAuthorizedTransaction(await f.intent(), f.update)
					).status,
				).toBe("committed");
				const statements = f.since(at);
				const index = (predicate: (sql: string) => boolean, from = 0) =>
					statements.findIndex((sql, i) => i >= from && predicate(sql));
				// The preliminary read: probe, gate and J lookup inside ONE deferred transaction.
				const preliminary = statements.indexOf("BEGIN DEFERRED");
				const probe = index(f.isRouteProbe, preliminary);
				const preliminaryLookup = index(f.isLookup, probe);
				const preliminaryEnd = index((sql) => sql === "COMMIT", probe);
				expect(preliminary).toBeGreaterThan(-1);
				expect(probe).toBeGreaterThan(preliminary);
				expect(preliminaryLookup).toBeGreaterThan(probe);
				expect(preliminaryEnd).toBeGreaterThan(preliminaryLookup);
				// No J lookup outside a transaction.
				let open = false;
				for (const sql of statements) {
					if (sql.startsWith("BEGIN")) open = true;
					else if (sql === "COMMIT" || sql === "ROLLBACK") open = false;
					else if (f.isLookup(sql)) expect(open).toBe(true);
				}
				const write = index((sql) => sql === "BEGIN IMMEDIATE", preliminaryEnd);
				// r14: exact protocol statements (never the composite `AS enrolled` route probe, which
				// mentions both relations), each searched STRICTLY after the previous one.
				const barrierTable = `"${c2ControlTables.barrier}"`;
				const barrierInsert = index(
					(sql) =>
						sql.startsWith("INSERT INTO") &&
						sql.includes(`${barrierTable} (tenant_id, revision)`) &&
						sql.includes("ON CONFLICT (tenant_id) DO NOTHING"),
					write + 1,
				);
				const barrier = index(
					(sql) =>
						sql.startsWith(
							"SELECT CAST(revision AS TEXT) AS revision, CAST(enrollment_lifecycle AS TEXT) AS enrollment_lifecycle FROM ",
						) && sql.endsWith(`${barrierTable} WHERE tenant_id = ?`),
					barrierInsert + 1,
				);
				const admission = index(
					(sql) =>
						sql.startsWith("SELECT") &&
						sql.includes(`"${c2ControlTables.admission}" AS a LEFT JOIN`) &&
						sql.includes(`"${c2ControlTables.admissionBootstrap}" AS b USING (tenant_id)`),
					barrier + 1,
				);
				const hRow = index(
					(sql) =>
						sql.includes("rolebook_control_hierarchy_tenant") && sql.includes("typeof(revision)"),
					admission,
				);
				const gate = index((sql) => sql.includes("rolebook_control_hierarchy_admission"), hRow + 1);
				const lookup = index(f.isLookup, gate);
				const target = index(f.isTargetProbe, lookup);
				const bootstrap = index((sql) => sql.includes("tenant_admin"), lookup);
				const identity = index(
					(sql) => sql.includes("identity_projection"),
					Math.max(target, bootstrap),
				);
				expect(write).toBeGreaterThan(preliminaryEnd);
				expect(barrierInsert).toBeGreaterThan(write);
				expect(barrier).toBeGreaterThan(barrierInsert);
				expect(admission).toBeGreaterThan(barrier);
				expect(hRow).toBeGreaterThan(admission);
				expect(gate).toBeGreaterThan(hRow);
				expect(lookup).toBeGreaterThan(gate);
				// Canonical R: JSON(["document","d1"]) sorts before JSON(["tenant_admin","admin"]).
				expect(target).toBeGreaterThan(lookup);
				expect(bootstrap).toBeGreaterThan(target);
				expect(identity).toBeGreaterThan(bootstrap);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R3 v4 race: the preliminary read misses, an INDEPENDENT protected writer commits the same intent, the target is deleted, and the first writer returns that J after its gate and before R", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const intent = await f.intent();
				let committed:
					| Awaited<
							ReturnType<ReturnType<typeof f.competitor.forScope>["withAuthorizedTransaction"]>
					  >
					| undefined;
				let called = false;
				const at = f.mark();
				const replayed = await f.race(
					() =>
						f.authority.forScope(f.scope).withAuthorizedTransaction(intent, async () => {
							called = true;
							return { version: "v9" };
						}),
					async () => {
						// The independent writer traverses its own current gate and commits J …
						committed = await f.competitor
							.forScope(f.scope)
							.withAuthorizedTransaction(intent, f.update);
						// … then the physical target is deleted (its link survives).
						f.db.run("DELETE FROM document WHERE workspace_id = ? AND id = 'd1'", [C2_TENANT]);
					},
				);
				expect(committed?.status).toBe("committed");
				expect(committed?.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				expect(replayed).toEqual({ status: "replayed", receipt: present(committed).receipt });
				expect(called).toBe(false);
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				// A write transaction exists: the preliminary read MISSED (a hit returns before it).
				expect(write).toBeGreaterThan(-1);
				expect(statements.slice(0, write).some(f.isLookup)).toBe(true);
				const writeStatements = statements.slice(write);
				expect(
					writeStatements.some(
						(sql) =>
							sql.includes("rolebook_control_hierarchy_tenant") && sql.includes("typeof(revision)"),
					),
				).toBe(true);
				expect(writeStatements.some(f.isLookup)).toBe(true);
				expect(writeStatements.some(f.isTargetProbe)).toBe(false);
				expect(f.journalRows().length).toBe(1);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R3 v4 race with a failing current gate: an INDEPENDENT writer's committed J is never returned or disclosed", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const intent = await f.intent();
				let called = false;
				const error = await c2Refusal(
					f.race(
						() =>
							f.authority.forScope(f.scope).withAuthorizedTransaction(intent, async () => {
								called = true;
								return { version: "v9" };
							}),
						async () => {
							await f.competitor.forScope(f.scope).withAuthorizedTransaction(intent, f.update);
							f.quarantine();
						},
					),
				);
				expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "quarantined" });
				expect(called).toBe(false);
				await expect(f.authority.forScope(f.scope).lookupReceipt(intent)).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "quarantined",
				});
				// The receipt exists (committed by the competitor) but was never disclosed.
				expect(f.journalRows().length).toBe(1);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 stored schema: v1 and v2 rows in the enrolled tenant decode by their OWN version and return verbatim after the current gate", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const journal = createMutationJournal("c2p");
				const v1Metadata = {
					schemaVersion: 1,
					scopeId: C2_TENANT,
					authorityEpoch: C2_EPOCH,
					policyVersion: "pre-enrollment",
					revisions: [{ domain: "policy", scope: "c2", revision: "1" }],
					evaluatedAt: "2026-11-14T00:00:00.000Z",
					consistency: {
						mode: "consistentLocalSnapshot",
						snapshotId: "historic",
						snapshotObservedAt: "2026-11-14T00:00:00.000Z",
					},
				};
				const v1Intent = await f.intent();
				const v1ReceiptId = crypto.randomUUID();
				await withImmediateRetry(f.executor, (tx) =>
					journal.record(
						tx,
						{
							environmentId: "c2",
							scopeId: C2_TENANT,
							actorType: "user",
							actorId: "alice",
							idempotencyKey: v1Intent.idempotencyKey,
							operation: "protected.update.v1",
							payloadDigest: protectedIntentDigest(v1Intent),
						},
						{
							receiptId: v1ReceiptId,
							result: { version: "v2" },
							metadata: v1Metadata as never,
							sealedAt: "2026-11-14T00:00:01.000Z",
							events: [],
						},
					),
				);
				const committed = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(await f.intent(), f.update);
				const scoped = f.authority.forScope(f.scope);
				let called = false;
				expect(await scoped.lookupReceipt(v1Intent)).toMatchObject({
					receiptId: v1ReceiptId,
					metadata: v1Metadata,
				});
				expect(
					await scoped.withAuthorizedTransaction(v1Intent, async () => {
						called = true;
						return { version: "v9" };
					}),
				).toMatchObject({
					status: "replayed",
					receipt: { receiptId: v1ReceiptId, metadata: { schemaVersion: 1 } },
				});
				expect(called).toBe(false);
				expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				f.quarantine();
				await expect(scoped.lookupReceipt(v1Intent)).rejects.toMatchObject({
					reason: "quarantined",
				});
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 inheriting callback commits schema 2; enrolled delete and move still refuse before lookup, R, or effect", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const scoped = f.authority.forScope(f.scope);
				f.setInheriting(["document", "folder", "workspace"]);
				const committed = await scoped.withAuthorizedTransaction(await f.intent(), f.update);
				expect(committed.status).toBe("committed");
				expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				expect(f.genericCalls()).toBe(0);
				expect(f.document()).toEqual([{ version: "v2", title: "after" }]);
				f.setInheriting(["folder", "workspace"]);
				const { payload: _payload, postVersion: _post, ...base } = await f.intent();
				const folderIncarnation = (id: string) =>
					String(
						(
							f.db
								.query(
									`SELECT incarnation_id FROM ${f.folderTables.owner} WHERE tenant_id = ? AND resource_id = ?`,
								)
								.get(C2_TENANT, id) as { incarnation_id?: unknown } | null
						)?.incarnation_id,
					);
				const at = f.mark();
				await expect(
					scoped.withManagedDelete({ ...base, expectedVersion: "v1" }),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
				await expect(
					scoped.withManagedMove({
						...base,
						postVersion: "v2",
						expectedVersion: "v1",
						sourceParent: { id: "f1", incarnationId: folderIncarnation("f1"), version: "v1" },
						destinationParent: { id: "f2", incarnationId: folderIncarnation("f2"), version: "v1" },
					}),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
				const held = f.since(at);
				expect(held.some(f.isLookup)).toBe(false);
				expect(held.some(f.isTargetProbe)).toBe(false);
				const batch = await scoped.withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: [
						{
							resource: base.resource,
							action: base.action,
							incarnationId: base.incarnationId,
							postVersion: "v3",
							expectedVersion: "v2",
							patch: { title: "batch" },
						},
					],
				});
				expect(batch.status).toBe("committed");
				expect(batch.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				expect(f.document()).toEqual([{ version: "v3", title: "batch" }]);
				expect(f.journalRows()).toHaveLength(2);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R1 no port: an enrolled tenant refuses all five receipt facades, replays, fresh writes and held kinds `enrolled` before any journal read or effect", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const intent = await f.intent();
				const committed = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(intent, f.update);
				expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				f.resetDocument();
				const scoped = f.portlessAuthority.forScope(f.scope);
				let called = false;
				const callback = async () => {
					called = true;
					return { version: "v2" };
				};
				const { payload: _payload, postVersion: _post, ...base } = await f.intent();
				const update = { ...base, postVersion: "v2", expectedVersion: "v1", patch: { title: "x" } };
				const move = {
					...base,
					postVersion: "v2",
					expectedVersion: "v1",
					sourceParent: { id: "f1", incarnationId: "x", version: "v1" },
					destinationParent: { id: "f2", incarnationId: "y", version: "v1" },
				};
				const batch = {
					idempotencyKey: intent.idempotencyKey,
					updates: [
						{
							resource: base.resource,
							action: base.action,
							incarnationId: base.incarnationId,
							postVersion: "v2",
							expectedVersion: "v1",
							patch: { title: "x" },
						},
					],
				};
				const at = f.mark();
				for (const attempt of [
					() => scoped.lookupReceipt(intent),
					() => scoped.lookupManagedReceipt(update),
					() => scoped.lookupManagedDeleteReceipt({ ...base, expectedVersion: "v1" }),
					() => scoped.lookupManagedMoveReceipt(move),
					() => scoped.lookupManagedUpdatesReceipt(batch),
					() => scoped.withAuthorizedTransaction(intent, callback),
					async () => scoped.withAuthorizedTransaction(await f.intent(), callback),
					() => scoped.withManagedUpdate(update),
					() => scoped.withManagedDelete({ ...base, expectedVersion: "v1" }),
					() => scoped.withManagedMove(move),
					() => scoped.withManagedUpdates(batch),
				])
					await expect(attempt()).rejects.toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "enrolled",
					});
				const statements = f.since(at);
				expect(statements.some(f.isLookup)).toBe(false);
				expect(statements.some(f.isTargetProbe)).toBe(false);
				expect(called).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows().length).toBe(1);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2-R4 flat control: the raw callback on a flat tenant needs no port, performs no preliminary journal lookup, keeps the caller spelling and returns v1 with legacy replay/lookup", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const scoped = f.portlessAuthority.forScope(f.flatScope);
				const intent = await f.intent({}, C2_FLAT_TENANT);
				let guardMetadata: ProtectedUpdateGuard["metadata"] | undefined;
				const at = f.mark();
				const first = await scoped.withAuthorizedTransaction(intent, async (guard) => {
					guardMetadata = guard.metadata;
					await guard.executor.query(
						"UPDATE document SET version = 'v2', title = 'after' WHERE workspace_id = ? AND id = 'd1' AND version = ?",
						[C2_FLAT_TENANT, guard.resourceVersion],
					);
					return { version: "v2" };
				});
				expect(first.status).toBe("committed");
				expect(first.receipt.metadata.schemaVersion).toBe(1);
				expect(guardMetadata?.schemaVersion).toBe(1);
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				expect(write).toBeGreaterThan(-1);
				// The preliminary step is the read-only route probe only: no J lookup precedes the write.
				expect(statements.slice(0, write).some(f.isLookup)).toBe(false);
				expect(statements.slice(write).some(f.isLookup)).toBe(true);
				const rows = f.journalRows(C2_FLAT_TENANT);
				expect(rows.map((row) => row.scope_id)).toEqual([C2_FLAT_TENANT]);
				expect(JSON.parse(rows[0]?.metadata ?? "{}")).toMatchObject({ schemaVersion: 1 });
				let replayCalled = false;
				expect(
					await scoped.withAuthorizedTransaction(intent, async () => {
						replayCalled = true;
						return { version: "v3" };
					}),
				).toEqual({ status: "replayed", receipt: first.receipt });
				expect(replayCalled).toBe(false);
				expect(await scoped.lookupReceipt(intent)).toEqual(first.receipt);
			} finally {
				await f.close();
			}
		}, 60_000);
		test("R5 ported facades: delete, move and batch lookups pass the current gate and then use exact-intent journal semantics", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const intent = await f.intent();
				const committed = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(intent, f.update);
				expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				const { payload: _payload, postVersion: _post, ...base } = intent;
				const scoped = f.authority.forScope(f.scope);
				const at = f.mark();
				for (const attempt of [
					() => scoped.lookupManagedDeleteReceipt({ ...base, expectedVersion: "v1" }),
					() =>
						scoped.lookupManagedMoveReceipt({
							...base,
							postVersion: "v2",
							expectedVersion: "v1",
							sourceParent: { id: "f1", incarnationId: "x", version: "v1" },
							destinationParent: { id: "f2", incarnationId: "y", version: "v1" },
						}),
					() =>
						scoped.lookupManagedUpdatesReceipt({
							idempotencyKey: intent.idempotencyKey,
							updates: [
								{
									resource: base.resource,
									action: base.action,
									incarnationId: base.incarnationId,
									postVersion: "v2",
									expectedVersion: "v1",
									patch: { title: "x" },
								},
							],
						}),
				])
					await expect(attempt()).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
				const statements = f.since(at);
				expect(statements.some((sql) => sql.includes("rolebook_control_hierarchy_admission"))).toBe(
					true,
				);
				expect(statements.some(f.isLookup)).toBe(true);
				expect(statements.some(f.isTargetProbe)).toBe(false);
				expect(f.journalRows().length).toBe(1);
				expect(await scoped.lookupReceipt(intent)).toEqual(committed.receipt);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("F2 current-gated lookup: epoch mismatch and a non-enrolled type disclose nothing; an inheriting type returns the stored receipt after the gate", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const journal = createMutationJournal("c2p");
				const v1Intent = await f.intent();
				await withImmediateRetry(f.executor, (tx) =>
					journal.record(
						tx,
						{
							environmentId: "c2",
							scopeId: C2_TENANT,
							actorType: "user",
							actorId: "alice",
							idempotencyKey: v1Intent.idempotencyKey,
							operation: "protected.update.v1",
							payloadDigest: protectedIntentDigest(v1Intent),
						},
						{
							receiptId: crypto.randomUUID(),
							result: { version: "v2" },
							metadata: {
								schemaVersion: 1,
								scopeId: C2_TENANT,
								authorityEpoch: C2_EPOCH,
								policyVersion: "pre-enrollment",
								revisions: [{ domain: "policy", scope: "c2", revision: "1" }],
								evaluatedAt: "2026-11-14T00:00:00.000Z",
								consistency: {
									mode: "consistentLocalSnapshot",
									snapshotId: "historic",
									snapshotObservedAt: "2026-11-14T00:00:00.000Z",
								},
							} as never,
							sealedAt: "2026-11-14T00:00:01.000Z",
							events: [],
						},
					),
				);
				const v2Intent = await f.intent();
				await f.authority.forScope(f.scope).withAuthorizedTransaction(v2Intent, f.update);
				const at = f.mark();
				const other = f.makeAuthority({ authorityEpoch: "epoch-other" }).forScope(f.scope);
				for (const intent of [v1Intent, v2Intent])
					await expect(other.lookupReceipt(intent)).rejects.toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "epoch_mismatch",
					});
				f.db.run(
					`UPDATE main."${c2ControlTables.admission}" SET enrolled_types = '["folder","workspace"]' WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				for (const intent of [v1Intent, v2Intent])
					await expect(f.authority.forScope(f.scope).lookupReceipt(intent)).rejects.toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "not_enrolled",
					});
				f.db.run(
					`UPDATE main."${c2ControlTables.admission}" SET enrolled_types = '["document","folder","workspace"]' WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				const refused = f.since(at);
				expect(refused.some(f.isLookup)).toBe(false);
				expect(refused.some(f.isTargetProbe)).toBe(false);
				f.setInheriting(["document", "folder", "workspace"]);
				expect(await f.authority.forScope(f.scope).lookupReceipt(v1Intent)).toMatchObject({
					metadata: { schemaVersion: 1 },
				});
				expect(await f.authority.forScope(f.scope).lookupReceipt(v2Intent)).toMatchObject({
					metadata: { schemaVersion: 2 },
				});
				expect(f.journalRows().length).toBe(2);
				f.setInheriting(["folder", "workspace"]);
				expect(await f.authority.forScope(f.scope).lookupReceipt(v1Intent)).toMatchObject({
					metadata: { schemaVersion: 1 },
				});
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 final batch seal: an ancestor membership expiry between the item seals and the final seal rolls back effect, receipt and outbox", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				f.db.run(
					`INSERT INTO ${f.folderTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, 'f1', 'user', 'alice', 'viewer', ?, 'user', 'alice', ?)`,
					[C2_TENANT, Date.now(), Date.now() + 6_000],
				);
				let seals = 0;
				f.trace.hook = (sql) => {
					if (!sql.includes("json_each(?)") || !sql.includes("AS now_ms")) return;
					seals += 1;
					if (seals === 3) c2SleepSync(7_000);
				};
				const {
					payload: _payload,
					idempotencyKey: _key,
					postVersion: _post,
					...base
				} = await f.intent();
				const error = await c2Refusal(
					f
						.makeAuthority({ maxLifetimeMs: 20_000 })
						.forScope(f.scope)
						.withManagedUpdates({
							idempotencyKey: crypto.randomUUID(),
							updates: [
								{
									resource: base.resource,
									action: base.action,
									incarnationId: base.incarnationId,
									postVersion: "v2",
									expectedVersion: "v1",
									patch: { title: "batch" },
								},
							],
						}),
				);
				expect(seals).toBe(3);
				expect(error).toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
				expect(f.db.query("SELECT event_id FROM c2p_outbox_v1").all()).toEqual([]);
			} finally {
				f.trace.hook = undefined;
				await f.close();
			}
		}, 60_000);

		test("C2 standalone lookup: an enrolled gate returns the stored receipt; a refused gate reads no journal", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const early = createSqliteProtectedWriteReceipts({
					receiptRoute: f.authority.receiptRoute(),
				});
				const beforeRead = f.mark();
				const scoped = early.forScope(f.scope);
				await expect(scoped.lookup({ idempotencyKey: "" })).rejects.toThrow(
					"Invalid receipt idempotency key",
				);
				await expect(scoped.lookup({ idempotencyKey: "bad\0key" })).rejects.toThrow(
					"Invalid receipt idempotency key",
				);
				await expect(scoped.lookup({ idempotencyKey: "a".repeat(129) })).rejects.toThrow(
					"Invalid receipt idempotency key",
				);
				expect(f.since(beforeRead)).toEqual([]);
				const intent = await f.intent();
				const committed = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(intent, f.update);
				const receipts = createSqliteProtectedWriteReceipts({
					receiptRoute: f.authority.receiptRoute(),
				});
				const isOutcome = (sql: string) =>
					sql.startsWith("SELECT receipt_id, result, metadata, sealed_at");
				const at = f.mark();
				expect(
					await receipts.forScope(f.scope).lookup({ idempotencyKey: intent.idempotencyKey }),
				).toEqual(committed.receipt);
				const success = f.since(at);
				const gate = success.findIndex((sql) => sql.includes("hierarchy_admission"));
				const outcome = success.findIndex(isOutcome);
				expect(gate).toBeGreaterThan(-1);
				expect(outcome).toBeGreaterThan(gate);
				expect(success.some(f.isLookup)).toBe(false);
				const mismatched = createSqliteProtectedWriteReceipts({
					receiptRoute: f.makeAuthority({ authorityEpoch: "epoch-other" }).receiptRoute(),
				});
				const refusedAt = f.mark();
				await expect(
					mismatched.forScope(f.scope).lookup({ idempotencyKey: intent.idempotencyKey }),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "epoch_mismatch" });
				f.db.run(
					`UPDATE main."${c2ControlTables.admission}" SET enrolled_types = '["folder","workspace"]' WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				await expect(
					receipts.forScope(f.scope).lookup({ idempotencyKey: intent.idempotencyKey }),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "not_enrolled" });
				const refused = f.since(refusedAt);
				expect(refused.some(isOutcome)).toBe(false);
				expect(refused.some(f.isLookup)).toBe(false);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 v3 batch receipt: floor 2 stays metadata v2; floor 3 records ordered per-target evidence; reverse order replays; a past validUntil still returns the stored receipt", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				await f.create("document", "d2", c2Ref("folder", "f2"));
				const emoji = "\uD83D\uDE00";
				const tilde = "\uFF5E";
				await f.create("document", emoji, c2Ref("folder", "f1"));
				await f.create("document", tilde, c2Ref("folder", "f2"));
				const incarnation = (id: string) =>
					String(
						(
							f.db
								.query(
									`SELECT incarnation_id FROM ${f.documentTables.owner} WHERE tenant_id = ? AND resource_id = ?`,
								)
								.get(C2_TENANT, id) as { incarnation_id?: unknown } | null
						)?.incarnation_id,
					);
				const item = (id: string, expected: string, post: string, title: string) => ({
					resource: c2Ref("document", id),
					action: "update",
					incarnationId: incarnation(id),
					postVersion: post,
					expectedVersion: expected,
					patch: { title },
				});
				const scoped = f.authority.forScope(f.scope);
				const versions = () =>
					f.db
						.query(
							"SELECT id, version FROM document WHERE workspace_id = ? AND id IN ('d1', 'd2') ORDER BY id",
						)
						.all(C2_TENANT);
				const at = f.mark();
				expect(() =>
					scoped.withManagedUpdates({
						idempotencyKey: crypto.randomUUID(),
						updates: [item("d1", "v1", "v2", "dup"), item("d1", "v1", "v2", "dup")],
					}),
				).toThrow("Duplicate batch resource");
				expect(() =>
					scoped.withManagedUpdates({
						idempotencyKey: crypto.randomUUID(),
						updates: Array.from({ length: 33 }, (_, index) =>
							item(`x${index}`, "v1", "v2", "nope"),
						),
					}),
				).toThrow("1 to 32 updates");
				expect(f.since(at)).toEqual([]);
				expect(versions()).toEqual([
					{ id: "d1", version: "v1" },
					{ id: "d2", version: "v1" },
				]);
				expect(f.journalRows()).toEqual([]);
				const legacyKey = crypto.randomUUID();
				const legacy = await scoped.withManagedUpdates({
					idempotencyKey: legacyKey,
					updates: [item("d2", "v1", "v2", "legacy-b"), item("d1", "v1", "v2", "legacy-a")],
				});
				expect(legacy.status).toBe("committed");
				expect(legacy.receipt.metadata.schemaVersion).toBe(2);
				expect(legacy.receipt.result).toEqual({
					updates: [
						{ resource: c2Ref("document", "d1"), version: "v2" },
						{ resource: c2Ref("document", "d2"), version: "v2" },
					],
				});
				const legacyReplay = await scoped.withManagedUpdates({
					idempotencyKey: legacyKey,
					updates: [item("d1", "v1", "v2", "legacy-a"), item("d2", "v1", "v2", "legacy-b")],
				});
				expect(legacyReplay).toMatchObject({
					status: "replayed",
					receipt: { receiptId: legacy.receipt.receiptId },
				});
				expect(canonicalValueJson(legacyReplay.receipt.metadata)).toBe(
					canonicalValueJson(legacy.receipt.metadata),
				);
				f.db.run(
					`UPDATE main."${f.admissionTable}" SET protected_batch_receipt_floor = 3 WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				const key = crypto.randomUUID();
				const committed = await scoped.withManagedUpdates({
					idempotencyKey: key,
					updates: [item("d2", "v2", "v3", "batch-b"), item("d1", "v2", "v3", "batch-a")],
				});
				expect(committed.status).toBe("committed");
				const metadata = committed.receipt.metadata;
				expect(metadata.schemaVersion).toBe(3);
				if (metadata.schemaVersion !== 3) throw new Error("expected metadata version 3");
				expect(metadata.targets.map((target) => target.resource)).toEqual([
					c2Ref("document", "d1"),
					c2Ref("document", "d2"),
				]);
				expect(committed.receipt.result).toEqual({
					updates: metadata.targets.map((target) => ({
						resource: target.resource,
						version: "v3",
					})),
				});
				for (const target of metadata.targets)
					expect(target.hierarchy.links[0]).toMatchObject(target.resource);
				const replayed = await scoped.withManagedUpdates({
					idempotencyKey: key,
					updates: [item("d1", "v2", "v3", "batch-a"), item("d2", "v2", "v3", "batch-b")],
				});
				expect(replayed.status).toBe("replayed");
				expect(canonicalValueJson(replayed.receipt.metadata)).toBe(canonicalValueJson(metadata));
				await expect(
					scoped.withManagedUpdates({
						idempotencyKey: key,
						updates: [item("d1", "v2", "v3", "changed"), item("d2", "v2", "v3", "batch-b")],
					}),
				).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
				const ordered = await scoped.withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: [item(tilde, "v1", "v2", "tilde"), item(emoji, "v1", "v2", "emoji")],
				});
				expect(ordered.receipt.result).toEqual({
					updates: [
						{ resource: c2Ref("document", emoji), version: "v2" },
						{ resource: c2Ref("document", tilde), version: "v2" },
					],
				});
				const singleKey = crypto.randomUUID();
				const single = await scoped.withManagedUpdates({
					idempotencyKey: singleKey,
					updates: [item("d1", "v3", "v4", "one")],
				});
				expect(single.receipt.metadata.schemaVersion).toBe(2);
				const receipts = createSqliteProtectedWriteReceipts({
					receiptRoute: f.authority.receiptRoute(),
				});
				expect(await receipts.forScope(f.scope).lookup({ idempotencyKey: legacyKey })).toEqual(
					legacy.receipt,
				);
				const stored = JSON.parse(
					(
						f.db
							.query("SELECT metadata FROM c2p_receipt_v1 WHERE idempotency_key = ?")
							.get(key) as { metadata: string }
					).metadata,
				) as {
					evaluatedAt: string;
					consistency: { mode?: string; authorityReadAt?: string };
					targets: { hierarchy: { validUntil: string | null } }[];
				};
				stored.evaluatedAt = "2020-01-01T00:00:00.000Z";
				if (stored.consistency.mode === "boundedStale")
					stored.consistency.authorityReadAt = stored.evaluatedAt;
				for (const target of stored.targets)
					target.hierarchy.validUntil = "2020-01-02T00:00:00.000Z";
				const published = await c2Publish(f.store, c2Policy2);
				const active = f.db
					.query("SELECT generation, digest FROM rolebook_policy_active WHERE singleton = 1")
					.get() as { generation: number; digest: string };
				expect(active.generation).toBeGreaterThan(0);
				expect(published).toBeDefined();
				f.db.run(
					`UPDATE main."${f.admissionTable}" SET policy_generation = ?, policy_active_digest = ? WHERE tenant_id = ?`,
					[active.generation, active.digest, C2_TENANT],
				);
				f.db.run("UPDATE c2p_receipt_v1 SET metadata = ? WHERE idempotency_key = ?", [
					canonicalValueJson(stored),
					key,
				]);
				const lookedUp = await receipts.forScope(f.scope).lookup({ idempotencyKey: key });
				expect(lookedUp?.metadata).toMatchObject({
					schemaVersion: 3,
					evaluatedAt: "2020-01-01T00:00:00.000Z",
				});
				if (lookedUp?.metadata.schemaVersion !== 3) throw new Error("expected stored metadata v3");
				expect(lookedUp.metadata.targets[0]?.hierarchy.validUntil).toBe("2020-01-02T00:00:00.000Z");
				expect(canonicalValueJson(lookedUp.metadata)).toBe(canonicalValueJson(stored));
				f.db.run("UPDATE c2p_receipt_v1 SET metadata = ? WHERE idempotency_key = ?", [
					canonicalValueJson({ schemaVersion: 3 }),
					singleKey,
				]);
				await expect(
					receipts.forScope(f.scope).lookup({ idempotencyKey: singleKey }),
				).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
			} finally {
				await f.close();
			}
		}, 60_000);

		test("C2 batch receipt floor: a floor the prefix did not capture, and a floor outside 2 or 3, rolls the batch back", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const {
					payload: _payload,
					idempotencyKey: _key,
					postVersion: _post,
					...base
				} = await f.intent();
				const batch = (title: string) =>
					f.authority.forScope(f.scope).withManagedUpdates({
						idempotencyKey: crypto.randomUUID(),
						updates: [
							{
								resource: base.resource,
								action: base.action,
								incarnationId: base.incarnationId,
								postVersion: "v2",
								expectedVersion: "v1",
								patch: { title },
							},
						],
					});
				for (const floor of [3, 4]) {
					f.armResultSeam({
						match: (sql) => sql.includes("protected_batch_receipt_floor"),
						mutate: (row) => {
							row.protected_batch_receipt_floor = floor;
						},
					});
					const error = await c2Refusal(batch(`floor-${floor}`));
					expect(f.resultSeamFired()).toBeGreaterThan(0);
					expect(error).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "protocol_floor",
					});
					f.disarmResults();
				}
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
				expect(f.db.query("SELECT event_id FROM c2p_outbox_v1").all()).toEqual([]);
			} finally {
				f.disarmResults();
				await f.close();
			}
		}, 60_000);

		test("C2 32-target enrolled batch records metadata version 3", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				f.db.run(
					`UPDATE main."${f.admissionTable}" SET protected_batch_receipt_floor = 3 WHERE tenant_id = ?`,
					[C2_TENANT],
				);
				const ids = Array.from({ length: 32 }, (_, index) => `b${String(index).padStart(2, "0")}`);
				for (const id of ids) await f.create("document", id, c2Ref("folder", "f1"));
				const incarnation = (id: string) =>
					String(
						(
							f.db
								.query(
									`SELECT incarnation_id FROM ${f.documentTables.owner} WHERE tenant_id = ? AND resource_id = ?`,
								)
								.get(C2_TENANT, id) as { incarnation_id?: unknown } | null
						)?.incarnation_id,
					);
				const committed = await f.authority.forScope(f.scope).withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: ids.map((id) => ({
						resource: c2Ref("document", id),
						action: "update",
						incarnationId: incarnation(id),
						postVersion: "v2",
						expectedVersion: "v1",
						patch: { title: id },
					})),
				});
				expect(committed.status).toBe("committed");
				expect(committed.receipt.metadata.schemaVersion).toBe(3);
				if (committed.receipt.metadata.schemaVersion !== 3)
					throw new Error("expected metadata version 3");
				expect(committed.receipt.metadata.targets).toHaveLength(32);
				expect(committed.receipt.metadata.revisions.length).toBeLessThan(65);
				expect(committed.receipt.result).toEqual({
					updates: ids.map((id) => ({ resource: c2Ref("document", id), version: "v2" })),
				});
				expect(f.db.query("SELECT event_id FROM c2p_outbox_v1").all().length).toBeGreaterThan(0);
			} finally {
				await f.close();
			}
		}, 180_000);

		test("F5 admission/gate refusals: building, readmit, protocol floor, admission epoch, policy/runtime incompatibility, missing and wrong bootstrap, and a first-party re-resolve mismatch are typed with no callback, effect or J disclosure", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const stored = await f.intent();
				await f.authority.forScope(f.scope).withAuthorizedTransaction(stored, f.update);
				f.resetDocument();
				let called = false;
				const callback = async () => {
					called = true;
					return { version: "v2" };
				};
				const admission = `main."${c2ControlTables.admission}"`;
				const run = (sql: string, values: unknown[] = [C2_TENANT]) =>
					f.db.run(sql, values as never);
				const isIdentityRead = (sql: string) =>
					sql.includes("identity_projection") &&
					sql.includes("CAST(revision AS TEXT) AS revision") &&
					sql.includes("AS expiry");
				const identityStages: { stage: string; revision: unknown; mutated: boolean }[] = [];
				const cases: readonly {
					readonly name: string;
					readonly apply: () => unknown;
					readonly restore: () => unknown;
					readonly reason?: string;
					readonly lookup?: boolean;
					readonly verify?: () => void;
				}[] = [
					{
						name: "building",
						apply: () => run(`UPDATE ${admission} SET state = 'building' WHERE tenant_id = ?`),
						restore: () => run(`UPDATE ${admission} SET state = 'active' WHERE tenant_id = ?`),
						reason: "building",
					},
					{
						name: "readmit (a new building lifecycle)",
						apply: () =>
							run(
								`UPDATE ${admission} SET state = 'building', lifecycle_generation = lifecycle_generation + 1 WHERE tenant_id = ?`,
							),
						restore: () =>
							run(
								`UPDATE ${admission} SET state = 'active', lifecycle_generation = lifecycle_generation - 1 WHERE tenant_id = ?`,
							),
						reason: "building",
					},
					{
						name: "protocol floor",
						apply: () => run(`UPDATE ${admission} SET protocol_floor = 99 WHERE tenant_id = ?`),
						restore: () => run(`UPDATE ${admission} SET protocol_floor = 1 WHERE tenant_id = ?`),
						reason: "protocol_floor",
					},
					{
						name: "admission epoch changed",
						apply: () =>
							run(`UPDATE ${admission} SET authority_epoch = 'epoch-x' WHERE tenant_id = ?`),
						restore: () =>
							run(`UPDATE ${admission} SET authority_epoch = ? WHERE tenant_id = ?`, [
								C2_EPOCH,
								C2_TENANT,
							]),
						reason: "epoch_mismatch",
					},
					{
						name: "missing bootstrap",
						apply: () => run("UPDATE tenant_admin SET id = 'admin-moved' WHERE workspace_id = ?"),
						restore: () => run("UPDATE tenant_admin SET id = 'admin' WHERE workspace_id = ?"),
					},
					{
						name: "wrong bootstrap incarnation",
						apply: () => run("UPDATE tenant_admin SET incarnation = '2' WHERE workspace_id = ?"),
						restore: () => run("UPDATE tenant_admin SET incarnation = '1' WHERE workspace_id = ?"),
					},
					{
						/**
						 * r4: ONLY the final re-resolve result is altered. Every post-clock read of the
						 * first-party projection row is traced in order with its UNMODIFIED revision: the
						 * initial resolve (judged at the captured instant, `<= (?)`), the issuer's eligibility
						 * fence and fact fence (judged by the database clock, `strftime`), then the final
						 * re-resolve — the only result mutated. The final read is reached only after the initial
						 * resolve and both fences passed, so the refusal is the re-resolve comparison's.
						 */
						name: "first-party re-resolve mismatch",
						apply: () => {
							identityStages.length = 0;
							f.armResultSeam({
								observe: (sql, rows) => {
									if (isIdentityRead(sql))
										identityStages.push({
											stage: sql.includes("strftime(") ? "fence" : "resolve",
											revision: rows[0]?.revision,
											mutated: false,
										});
								},
								match: (sql) =>
									isIdentityRead(sql) &&
									!sql.includes("strftime(") &&
									identityStages.map((entry) => entry.stage).join(",") ===
										"resolve,fence,fence,resolve",
								mutate: (row) => {
									const final = identityStages.at(-1);
									if (final) final.mutated = true;
									row.revision = "999999";
								},
							});
						},
						restore: () => f.disarmResults(),
						reason: "identity_unavailable",
						lookup: false,
						verify: () => {
							const current = f.db
								.query(
									"SELECT CAST(revision AS TEXT) AS revision FROM identity_projection WHERE tenant_id = ? AND id = ?",
								)
								.get(C2_TENANT, f.scope.actor.id) as { revision: string } | null;
							expect(current?.revision).toBeDefined();
							expect(current?.revision).not.toBe("999999");
							// initial resolve → issuer eligibility fence → issuer fact fence → final re-resolve;
							// no identity read after the refused comparison (no seal fence).
							expect(identityStages).toEqual([
								{ stage: "resolve", revision: current?.revision, mutated: false },
								{ stage: "fence", revision: current?.revision, mutated: false },
								{ stage: "fence", revision: current?.revision, mutated: false },
								{ stage: "resolve", revision: current?.revision, mutated: true },
							]);
							expect(f.resultSeamFired()).toBe(1);
							expect(called).toBe(false);
							expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
							expect(f.journalRows().length).toBe(1);
						},
					},
				];
				for (const testCase of cases) {
					testCase.apply();
					const at = f.mark();
					const write = await c2Refusal(
						f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
					);
					expect({ name: testCase.name, code: (write as { code?: unknown }).code }).toEqual({
						name: testCase.name,
						code: "HIERARCHY_UNAVAILABLE",
					});
					if (testCase.reason)
						expect({ name: testCase.name, reason: (write as { reason?: unknown }).reason }).toEqual(
							{
								name: testCase.name,
								reason: testCase.reason,
							},
						);
					if (testCase.lookup !== false)
						await expect(f.authority.forScope(f.scope).lookupReceipt(stored)).rejects.toMatchObject(
							{
								code: "HIERARCHY_UNAVAILABLE",
							},
						);
					expect({ name: testCase.name, lookup: f.since(at).some(f.isLookup) }).toEqual({
						name: testCase.name,
						lookup: testCase.lookup === false,
					});
					testCase.verify?.();
					testCase.restore();
				}
				// Policy/runtime identity incompatibility (irreversible: last).
				await c2Publish(f.store, c2Policy2);
				await expect(
					f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
				await expect(f.authority.forScope(f.scope).lookupReceipt(stored)).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "policy_incompatible",
				});
				expect(called).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows().length).toBe(1);
			} finally {
				f.disarmResults();
				await f.close();
			}
		}, 60_000);

		test("F5 H cardinality: zero and duplicate admitted H rows are typed corrupt before any J read, R, callback or effect", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				let called = false;
				const callback = async () => {
					called = true;
					return { version: "v2" };
				};
				const hierarchy = c2ControlTables.hierarchyTenant;
				// TEST-OWNED schema surgery on the admin connection (foreign keys off for it only):
				// rebuild H without its key, so it can hold a duplicate.
				f.db.exec("PRAGMA foreign_keys=OFF");
				f.db.exec(`ALTER TABLE main."${hierarchy}" RENAME TO "${hierarchy}_keyed"`);
				f.db.exec(`CREATE TABLE main."${hierarchy}" AS SELECT * FROM main."${hierarchy}_keyed"`);
				for (const count of [2, 0]) {
					if (count === 2)
						f.db.run(
							`INSERT INTO main."${hierarchy}" SELECT * FROM main."${hierarchy}" WHERE tenant_id = ?`,
							[C2_TENANT],
						);
					else f.db.run(`DELETE FROM main."${hierarchy}" WHERE tenant_id = ?`, [C2_TENANT]);
					expect(
						f.db
							.query(`SELECT count(*) AS n FROM main."${hierarchy}" WHERE tenant_id = ?`)
							.get(C2_TENANT),
					).toEqual({ n: count });
					const at = f.mark();
					await expect(
						f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
					).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
					const statements = f.since(at);
					const write = statements.indexOf("BEGIN IMMEDIATE");
					expect(statements.slice(write).some(f.isLookup)).toBe(false);
					expect(statements.some(f.isTargetProbe)).toBe(false);
				}
				expect(called).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				await f.close();
			}
		}, 60_000);

		test("F5 bootstrap alias: an adapter over the profile's bootstrap relation can never be configured, so no protected target can alias the bootstrap R row", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const aliasAdapter = createSqliteSharingAdapter({
					executor: f.executor,
					resource: {
						resourceType: "tenant_admin",
						table: "tenant_admin",
						tenantColumn: "workspace_id",
						idColumn: "id",
						resourceVersionColumn: "version",
						sharingTablePrefix: "c2ta",
						resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
							trustedResource({ type: "tenant_admin", id: String(row.id) }, [], {}),
					},
					fencePolicy: createSqlitePolicyFence(),
					lockEligibleSubjects: f.projection.lockEligibleSubjects,
					revalidateAuthorizationFacts: f.projection.revalidateAuthorizationFacts,
				});
				expect(() =>
					configureSqliteAdapterHierarchyReads(aliasAdapter, {
						authorityEpoch: C2_EPOCH,
						configurationGeneration: f.generation,
						identity: f.projection.identity,
						fences: f.projection,
						bootstrap: f.bootstrap,
					}),
				).toThrow();
			} finally {
				await f.close();
			}
		}, 60_000);

		test("F3 opening contention: SQLITE_BUSY at the write's BEGIN IMMEDIATE after a proved enrolled preliminary route is typed serialization_conflict with no callback, effect or J", async () => {
			const f = await c2EnrolledFixture(driver);
			/**
			 * The independent writer. bun / worker: the fixture's bun:sqlite admin connection (the same
			 * native SQLite as their protected connection). libSQL: a SECOND libSQL client on the same
			 * file. A bun:sqlite holder cannot stand in for it: bun:sqlite and libSQL are separate native
			 * SQLite implementations in this one process, so their POSIX advisory locks never conflict
			 * and the protected libSQL write would not observe the lock. A libSQL holder shares the
			 * protected connection's SQLite lock bookkeeping, so its `BEGIN IMMEDIATE` (taken by
			 * `transaction("write")`) really blocks the protected writer. Held until the refusal.
			 */
			let holder: ReturnType<typeof createClient> | undefined;
			let held: Awaited<ReturnType<ReturnType<typeof createClient>["transaction"]>> | undefined;
			let bunHeld = false;
			const release = async () => {
				try {
					if (held) {
						const tx = held;
						held = undefined;
						try {
							await tx.rollback();
						} finally {
							tx.close();
						}
					}
				} finally {
					try {
						if (holder) {
							const client = holder;
							holder = undefined;
							client.close();
						}
					} finally {
						if (bunHeld) {
							bunHeld = false;
							f.db.exec("ROLLBACK");
						}
					}
				}
			};
			try {
				let called = false;
				let locked = false;
				/** Trace position when the independent writer's lock was confirmed held. */
				let lockedAt = -1;
				const intent = await f.intent();
				const at = f.mark();
				const error = await c2Refusal(
					f.race(
						() =>
							f.authority.forScope(f.scope).withAuthorizedTransaction(intent, async () => {
								called = true;
								return { version: "v2" };
							}),
						async () => {
							// Another connection takes the write lock after the preliminary gate.
							if (driver === "libsql") {
								holder = createClient({ url: `file:${f.path}` });
								held = await holder.transaction("write");
							} else {
								f.db.exec("BEGIN IMMEDIATE");
								bunHeld = true;
							}
							locked = true;
							lockedAt = f.mark();
						},
					),
				);
				// The writer was held through the refusal; only now is it released.
				await release();
				expect(locked).toBe(true);
				expect(error).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "serialization_conflict",
				});
				// The protected write's BEGIN IMMEDIATE was really attempted, after the proved enrolled
				// preliminary route and while the independent writer held the lock; nothing ran past it.
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				expect(write).toBeGreaterThan(-1);
				expect(write).toBeGreaterThanOrEqual(lockedAt - at);
				expect(statements.slice(0, write).some(f.isRouteProbe)).toBe(true);
				expect(statements.slice(write + 1).some(f.isLookup)).toBe(false);
				expect(statements.slice(write + 1).some(f.isTargetProbe)).toBe(false);
				expect(statements.slice(write + 1).some(f.isClock)).toBe(false);
				expect(called).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				try {
					await release();
				} finally {
					await f.close();
				}
			}
		}, 60_000);

		test("F3 opening contention: SQLITE_BUSY at an enrolled batch's BEGIN IMMEDIATE is serialization_conflict with no effect or J", async () => {
			const f = await c2EnrolledFixture(driver);
			let holder: ReturnType<typeof createClient> | undefined;
			let held: Awaited<ReturnType<ReturnType<typeof createClient>["transaction"]>> | undefined;
			let bunHeld = false;
			const release = async () => {
				try {
					if (held) {
						const tx = held;
						held = undefined;
						try {
							await tx.rollback();
						} finally {
							tx.close();
						}
					}
				} finally {
					try {
						if (holder) {
							const client = holder;
							holder = undefined;
							client.close();
						}
					} finally {
						if (bunHeld) {
							bunHeld = false;
							f.db.exec("ROLLBACK");
						}
					}
				}
			};
			try {
				const {
					payload: _payload,
					idempotencyKey: _key,
					postVersion: _post,
					...base
				} = await f.intent();
				let locked = false;
				const at = f.mark();
				const error = await c2Refusal(
					f.race(
						() =>
							f.authority.forScope(f.scope).withManagedUpdates({
								idempotencyKey: crypto.randomUUID(),
								updates: [
									{
										resource: base.resource,
										action: base.action,
										incarnationId: base.incarnationId,
										postVersion: "v2",
										expectedVersion: "v1",
										patch: { title: "busy" },
									},
								],
							}),
						async () => {
							if (driver === "libsql") {
								holder = createClient({ url: `file:${f.path}` });
								held = await holder.transaction("write");
							} else {
								f.db.exec("BEGIN IMMEDIATE");
								bunHeld = true;
							}
							locked = true;
						},
					),
				);
				await release();
				expect(locked).toBe(true);
				expect(error).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "serialization_conflict",
				});
				expect(f.since(at).some((sql) => sql === "BEGIN IMMEDIATE")).toBe(true);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				try {
					await release();
				} finally {
					await f.close();
				}
			}
		}, 60_000);

		test("F5 route transition: a tenant whose enrollment starts between the flat preliminary read and the write is refused in-write before any J read, R, callback or effect", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				let called = false;
				const intent = await f.intent({}, C2_FLAT_TENANT);
				const at = f.mark();
				const error = await c2Refusal(
					f.race(
						() =>
							f.authority.forScope(f.flatScope).withAuthorizedTransaction(intent, async () => {
								called = true;
								return { version: "v2" };
							}),
						async () => {
							f.markBarrier(C2_FLAT_TENANT, 1);
						},
					),
				);
				expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				expect(write).toBeGreaterThan(-1);
				expect(statements.slice(0, write).some(f.isRouteProbe)).toBe(true);
				expect(statements.slice(write).some(f.isLookup)).toBe(false);
				expect(statements.some(f.isTargetProbe)).toBe(false);
				expect(called).toBe(false);
				expect(f.journalRows(C2_FLAT_TENANT)).toEqual([]);
			} finally {
				await f.close();
			}
		}, 60_000);

		/**
		 * r16 (SQLite twin of PG r15): the bound first-party protocol-1 issuer itself rejects with
		 * ConsistencyUnavailableError (its projection row's `assignments` is not an array) during an
		 * ACTIVE ENROLLED protected write; it is typed `identity_unavailable` before the issuer's
		 * fence (on SQLite: its database-clock `strftime` projection reads), callback, effect or J.
		 */
		test("C2 bound issuer consistency: an active enrolled write whose bound first-party issuer rejects with ConsistencyUnavailableError is typed identity_unavailable before the issuer fence, callback, effect or J write", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				f.db.run(
					"UPDATE identity_projection SET assignments = '{}', revision = revision + 1 WHERE tenant_id = ? AND subject_type = 'user' AND id = 'alice'",
					[C2_TENANT],
				);
				let called = false;
				const at = f.mark();
				await expect(
					f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), async () => {
						called = true;
						return { version: "v2" };
					}),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "identity_unavailable" });
				const statements = f.since(at);
				const write = statements.indexOf("BEGIN IMMEDIATE");
				expect(write).toBeGreaterThan(-1);
				const identityReads = statements
					.slice(write)
					.filter((sql) => sql.includes("identity_projection") && sql.includes("AS expiry"));
				// Exactly the issuer's resolve at the captured instant (`<= (?)`); never its fence reads,
				// which judge expiry by the database clock (`strftime`).
				expect(identityReads.length).toBe(1);
				expect(identityReads.some((sql) => sql.includes("strftime("))).toBe(false);
				expect(f.genericCalls()).toBe(0);
				expect(f.genericFenceCalls()).toBe(0);
				expect(called).toBe(false);
				expect(f.document()).toEqual([{ version: "v1", title: "before" }]);
				expect(f.journalRows()).toEqual([]);
			} finally {
				await f.close();
			}
		}, 60_000);

		/**
		 * r16: the bound issuer reports a LIVE FINITE identity expiry for the actor. An active enrolled
		 * raw callback commits a schema-2 receipt at the captured write instant, before that expiry: the
		 * issuer's ISO expiry flows (as exact milliseconds) into the seal, and the generic resolver and
		 * fences stay unused.
		 */
		test("C2 finite identity expiry: an active enrolled write whose bound issuer reports a future identity expiry commits a schema-2 receipt at the captured instant, sealed before that expiry, with generic authority unused", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const expiresAt = Date.now() + 10 * 60_000;
				f.db.run(
					"UPDATE identity_projection SET expires_at = ?, revision = revision + 1 WHERE tenant_id = ? AND subject_type = 'user' AND id = 'alice'",
					[expiresAt, C2_TENANT],
				);
				f.captureClock();
				let guardEvaluatedAt: string | undefined;
				const at = f.mark();
				const committed = await f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(await f.intent(), async (guard) => {
						guardEvaluatedAt = guard.metadata.evaluatedAt;
						return f.update(guard);
					});
				f.disarmResults();
				expect(committed.status).toBe("committed");
				expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				const statements = f.since(at);
				const write = at + statements.indexOf("BEGIN IMMEDIATE");
				const reading = f.clockReadings.find((entry) => entry.at > write);
				expect(reading).toBeDefined();
				const milliseconds = Number(reading?.value);
				expect(Number.isSafeInteger(milliseconds)).toBe(true);
				const captured = new Date(milliseconds).toISOString();
				expect(guardEvaluatedAt).toBe(captured);
				expect(committed.receipt.metadata.evaluatedAt).toBe(captured);
				const sealedAt = Date.parse(committed.receipt.sealedAt);
				expect(sealedAt).toBeGreaterThanOrEqual(milliseconds);
				expect(sealedAt).toBeLessThan(expiresAt);
				// The bound issuer's own reads ran (resolve at the instant, fence by database clock).
				const identityReads = f.trace.statements
					.slice(write)
					.filter((sql) => sql.includes("identity_projection") && sql.includes("AS expiry"));
				expect(identityReads.some((sql) => !sql.includes("strftime("))).toBe(true);
				expect(identityReads.some((sql) => sql.includes("strftime("))).toBe(true);
				expect(f.genericCalls()).toBe(0);
				expect(f.genericFenceCalls()).toBe(0);
				expect(f.document()).toEqual([{ version: "v2", title: "after" }]);
				expect(f.journalRows().length).toBe(1);
			} finally {
				f.disarmResults();
				await f.close();
			}
		}, 60_000);

		/**
		 * r10 on an ENROLLED tenant (t1, active, `document` non-inheriting): delete runs the routed
		 * preliminary read — probe, CURRENT gate — and refuses `enrolled` there, before J, a write
		 * transaction, or a target read. Batch is an enrolled update: it passes that gate and commits
		 * one schema-2 receipt.
		 */
		test("R10 enrolled route: delete refuses `enrolled` after the current gate and before J or R; batch commits schema 2", async () => {
			const f = await c2EnrolledFixture(driver);
			try {
				const scoped = f.authority.forScope(f.scope);
				const { payload: _payload, postVersion: _post, ...base } = await f.intent();
				const at = f.mark();
				await expect(
					scoped.withManagedDelete({
						...base,
						idempotencyKey: crypto.randomUUID(),
						expectedVersion: "v1",
					}),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
				const statements = f.since(at);
				const probe = statements.findIndex(f.isRouteProbe);
				expect(probe).toBeGreaterThan(-1);
				expect(
					statements.slice(probe + 1).some((sql) => sql.includes(c2ControlTables.admission)),
				).toBe(true);
				expect(statements.includes("BEGIN IMMEDIATE")).toBe(false);
				expect(statements.some(f.isLookup)).toBe(false);
				expect(statements.some(f.isTargetProbe)).toBe(false);
				const batch = await scoped.withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: [
						{
							resource: base.resource,
							action: base.action,
							incarnationId: base.incarnationId,
							postVersion: "v2",
							expectedVersion: "v1",
							patch: { title: "batch" },
						},
					],
				});
				expect(batch.status).toBe("committed");
				expect(batch.receipt.metadata).toMatchObject({ schemaVersion: 2 });
				expect(f.document()).toEqual([{ version: "v2", title: "batch" }]);
				expect(f.journalRows()).toHaveLength(1);
			} finally {
				await f.close();
			}
		}, 60_000);

		/**
		 * r10 held route transitions (independent cases, each on a fresh fixture). After the flat
		 * preliminary read (a legacy c2p lookup) and before the protected write's BEGIN IMMEDIATE, the
		 * flat tenant becomes an ACTIVE, ADMITTED tenant through the real C1 lifecycle on the
		 * independent connection (enroll → inventory → activate), then the case's test-owned
		 * admission state applies. The write's own probe routes enrolled and the CURRENT gate decides
		 * before the terminal held `enrolled`. Contention: SQLITE_BUSY (on the worker a real protocol
		 * SQL reply) at the current gate's first admission read AFTER the write's probe observed
		 * enrolled → `serialization_conflict`. Never a c2p J read, target read or effect in the write.
		 */
		for (const transition of [
			{
				name: "held delete, default document inheritance",
				kind: "delete",
				state: "inheriting",
				expected: { code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" },
			},
			{
				name: "held delete, non-inheriting",
				kind: "delete",
				state: "nonInheriting",
				expected: { code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" },
			},
			{
				name: "held delete, admission epoch changed",
				kind: "delete",
				state: "epoch",
				expected: { code: "HIERARCHY_UNAVAILABLE", reason: "epoch_mismatch" },
			},
			{
				name: "held delete, document removed from the enrolled types",
				kind: "delete",
				state: "notEnrolled",
				expected: { code: "HIERARCHY_UNAVAILABLE", reason: "not_enrolled" },
			},
			{
				name: "held delete, contention inside the in-write current gate",
				kind: "delete",
				state: "contention",
				expected: { code: "HIERARCHY_UNAVAILABLE", reason: "serialization_conflict" },
			},
			{
				name: "held batch, contention inside the in-write current gate",
				kind: "batch",
				state: "contention",
				expected: { code: "HIERARCHY_UNAVAILABLE", reason: "serialization_conflict" },
			},
		] as const)
			test(`F5 route transition (${transition.name}): a flat tenant activated between the flat preliminary read and the write is decided by the in-write current gate before any c2p J read, target read or effect`, async () => {
				const f = await c2EnrolledFixture(driver);
				const { kind, state } = transition;
				let injected = 0;
				try {
					const scoped = f.authority.forScope(f.flatScope);
					const {
						payload: _payload,
						postVersion: _post,
						...base
					} = await f.intent({}, C2_FLAT_TENANT);
					const admission = `main."${c2ControlTables.admission}"`;
					const flatControl = f.secondControl.forTenant({
						tenantId: C2_FLAT_TENANT,
						actor: c2User("alice"),
					});
					const at = f.mark();
					const error = await c2Refusal(
						f.race(
							() =>
								kind === "delete"
									? scoped.withManagedDelete({
											...base,
											idempotencyKey: crypto.randomUUID(),
											expectedVersion: "v1",
										})
									: scoped.withManagedUpdates({
											idempotencyKey: crypto.randomUUID(),
											updates: [
												{
													resource: base.resource,
													action: base.action,
													incarnationId: base.incarnationId,
													postVersion: "v2",
													expectedVersion: "v1",
													patch: { title: "batch" },
												},
											],
										}),
							async () => {
								// t2's operator (the SAME self-scoped `tenant_operator` as t1), installed only
								// now, after the flat preliminary read, before public enrollment.
								f.setIdentity(C2_FLAT_TENANT, "alice", [
									["tenant_operator", "tenant_admin", "admin"],
								]);
								for (const [type, id] of [
									["workspace", "w1"],
									["folder", "f1"],
								] as const) {
									f.db.run(
										`INSERT INTO ${type}_rolebook_owner(tenant_id,resource_id,subject_type,subject_id,created_at,created_by_type,created_by_id,incarnation_id) VALUES (?,?,'user','alice',0,'user','alice',?)`,
										[C2_FLAT_TENANT, id, crypto.randomUUID()],
									);
								}
								expect(
									await flatControl.enrollForAdoption({
										idempotencyKey: `r10-${kind}-${state}-enroll-${crypto.randomUUID()}`,
									}),
								).toMatchObject({ status: "enrolled" });
								expect(
									await flatControl.adoptBatch({
										idempotencyKey: "place",
										placements: [
											{ resource: c2Ref("workspace", "w1"), parent: null },
											{ resource: c2Ref("folder", "f1"), parent: c2Ref("workspace", "w1") },
											{ resource: c2Ref("document", "d1"), parent: c2Ref("folder", "f1") },
										],
									}),
								).toMatchObject({ status: "adopted" });
								expect(await f.secondOperations.runInventoryBatch(C2_FLAT_TENANT)).toEqual({
									status: "complete",
								});
								expect(
									await flatControl.activate({
										idempotencyKey: `r10-${kind}-${state}-activate-${crypto.randomUUID()}`,
									}),
								).toMatchObject({ status: "activated" });
								// Test-owned admission state (as t1's `setInheriting`), after activation.
								if (state !== "inheriting")
									f.db.run(`UPDATE ${admission} SET inheriting_types = ? WHERE tenant_id = ?`, [
										JSON.stringify(["folder", "workspace"]),
										C2_FLAT_TENANT,
									]);
								if (state === "epoch")
									f.db.run(
										`UPDATE ${admission} SET authority_epoch = 'epoch-x' WHERE tenant_id = ?`,
										[C2_FLAT_TENANT],
									);
								if (state === "notEnrolled")
									f.db.run(`UPDATE ${admission} SET enrolled_types = ? WHERE tenant_id = ?`, [
										JSON.stringify(["folder", "workspace"]),
										C2_FLAT_TENANT,
									]);
								if (state === "contention") {
									// After the WRITE's own probe observed enrolled, the current gate's first
									// admission read fails busy (bun/libSQL: a statement error; worker: a real
									// protocol SQL reply for that request).
									let probed = false;
									const gateRead = (sql: string) =>
										probed &&
										injected === 0 &&
										sql.includes(c2ControlTables.admission) &&
										!f.isRouteProbe(sql);
									if (driver === "worker")
										f.trace.workerReply = (sql) => {
											if (!gateRead(sql.trim())) return undefined;
											injected += 1;
											return {
												ok: false,
												error: {
													type: "sql",
													name: "SQLiteError",
													message: "database is locked",
													code: "SQLITE_BUSY",
												},
												inTransaction: true,
											};
										};
									f.trace.hook = (sql) => {
										const text = sql.trim();
										if (f.isRouteProbe(text)) probed = true;
										else if (driver !== "worker" && gateRead(text)) {
											injected += 1;
											throw Object.assign(new Error("database is locked"), {
												code: "SQLITE_BUSY",
											});
										}
									};
								}
							},
						),
					);
					f.trace.hook = undefined;
					f.trace.workerReply = undefined;
					expect(error).toMatchObject(transition.expected);
					if (state === "contention") expect(injected).toBe(1);
					// The transition really happened: t2 is now an active admitted tenant.
					expect(
						f.db.query(`SELECT state FROM ${admission} WHERE tenant_id = ?`).all(C2_FLAT_TENANT),
					).toEqual([{ state: "active" }]);
					const statements = f.since(at);
					const write = statements.indexOf("BEGIN IMMEDIATE");
					expect(write).toBeGreaterThan(-1);
					// The flat preliminary read: its probe and its legacy c2p lookup before the write.
					expect(statements.slice(0, write).some(f.isRouteProbe)).toBe(true);
					expect(statements.slice(0, write).some(f.isLookup)).toBe(true);
					// The write's probe, then the CURRENT gate's admission read in the same transaction.
					const inWrite = statements.slice(write);
					const probe = inWrite.findIndex(f.isRouteProbe);
					expect(probe).toBeGreaterThan(-1);
					expect(
						inWrite.slice(probe + 1).some((sql) => sql.includes(c2ControlTables.admission)),
					).toBe(true);
					expect(inWrite.some(f.isLookup)).toBe(false);
					expect(statements.some(f.isTargetProbe)).toBe(false);
					expect(
						inWrite.some((sql) => /^(UPDATE|DELETE)\b/i.test(sql) && /\bdocument\b/.test(sql)),
					).toBe(false);
					expect(f.document(C2_FLAT_TENANT)).toEqual([{ version: "v1", title: "before" }]);
					expect(f.journalRows(C2_FLAT_TENANT)).toEqual([]);
				} finally {
					f.trace.hook = undefined;
					f.trace.workerReply = undefined;
					await f.close();
				}
			}, 60_000);
	},
);
