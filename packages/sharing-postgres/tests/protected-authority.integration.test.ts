import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql as prismaSql } from "@prisma/client-runtime-utils";
import {
	canonicalPolicyJson,
	canonicalValueJson,
	definePolicy,
	trustedResource,
} from "@rolebook/core";
import { createSharingCore } from "@rolebook/server/core";
import { nextResourceVersion } from "@rolebook/sharing";
import {
	createDelegatedAttemptSealer,
	generateListingCursorKey,
	type RestoreEpochAuthority,
} from "@rolebook/sharing";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	policyDigest,
} from "@rolebook/sharing";
import type { AuthorizationDecisionMetadata } from "@rolebook/sharing";
import { protectedWritePolicy, protectedWriteDecisionFixtures } from "@rolebook/sharing-testkit";
import {
	getVersionedTransactionRuntime,
	enrollHierarchyTenant,
	evaluateLoadedAccess,
	hierarchyTypeGraph,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	bindHierarchyCommandConfiguration,
	captureHierarchyDecisionMetadata,
	type HierarchyAuthorizationDecisionMetadata,
	type HierarchyBatchAuthorizationDecisionMetadata,
	HierarchyUnavailableError,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { sql as drizzleSql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import {
	delegatedJournalScenarios,
	journalScope,
} from "../../sharing/tests/delegated-journal-scenarios.js";
import { service as grantService } from "../../sharing/tests/delegation-store-scenarios.js";
import { createPostgresSharingAdapter } from "../src/adapter.js";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createPostgresHierarchyControl,
	postgresHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { configurePostgresAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { hierarchyControlTables, postgresHierarchySession } from "../src/hierarchy-store.js";
import { HIERARCHY_CONTROL_PREFIX } from "../src/hierarchy-store.js";
import {
	createPostgresLocalIdentityProjection,
	createPostgresProtectedWriteOutbox,
} from "../src/index.js";
import {
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteReceipts,
	type MutationReceipt,
	type ProtectedUpdateGuard,
	type TransactionalTenantIdentityResolver,
} from "../src/index.js";
import { applyPostgresMigrations } from "../src/migrate.js";
import { createMutationJournal, protectedIntentDigest } from "../src/mutation-journal.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import {
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	getPostgresPolicyAuthority,
} from "../src/policy-store.js";
import { createProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { readAuthorizationAccessInTransaction, sealAuthorizationAccess } from "../src/reads.js";
import { createResourceSharingMigrations, sharingTables } from "../src/schema.js";
import { withSerializableRetry } from "../src/sql.js";
import {
	commandMap as c2CommandMap,
	EPOCH as C2_EPOCH,
	invitationKey as c2InvitationKey,
	policy as c2Policy,
	policy2 as c2Policy2,
	publish as c2Publish,
	ref as c2Ref,
	remote as c2Remote,
	sharingConfig as c2SharingConfig,
	TYPES as C2_TYPES,
	tracePool,
	user as c2User,
} from "./hierarchy-control-fixture.js";
import { testDoubleEnrollmentPolicy } from "./policy-identity-test-double.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
suite("67 protected application update", () => {
	const schema = `protected_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema} -c statement_timeout=5000`,
	});
	let clockHook: (() => Promise<void>) | undefined;
	/** Loses the acknowledgement of the next protected WRITE COMMIT (the journal-recording one). */
	let loseCommitAcknowledgement = false;
	/** F1: loses the acknowledgement of the next PRELIMINARY read COMMIT (route probe, no journal). */
	let losePreliminaryAcknowledgement = false;
	let preliminaryCommits = 0;
	let journalStatements = 0;
	let recoveryBounds = 0;
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			// F1 phase-aware COMMIT seam: per transaction, whether it recorded the receipt journal
			// (the protected WRITE) or ran the read-only route probe (the preliminary read).
			let journalWritten = false;
			let routeProbed = false;
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					if (sql.includes("set_config('lock_timeout'")) recoveryBounds++;
					if (/_receipt_v1|_delegated_outcome_v1/.test(sql)) journalStatements++;
					if (sql.startsWith("INSERT INTO") && sql.includes("_receipt_v1")) journalWritten = true;
					if (sql.includes("AS enrolled")) routeProbed = true;
					const result = await client.query(sql, values ? [...values] : undefined);
					if (clockHook && sql.includes("pg_current_snapshot()")) await clockHook();
					if (sql === "COMMIT" || sql === "ROLLBACK") {
						const write = journalWritten;
						const preliminary = routeProbed && !journalWritten;
						journalWritten = false;
						routeProbed = false;
						if (sql === "COMMIT" && preliminary) preliminaryCommits += 1;
						if (sql === "COMMIT" && loseCommitAcknowledgement && write) {
							loseCommitAcknowledgement = false;
							throw new Error("Lost COMMIT acknowledgement after server commit");
						}
						if (sql === "COMMIT" && losePreliminaryAcknowledgement && preliminary) {
							losePreliminaryAcknowledgement = false;
							throw new Error("Lost preliminary read COMMIT acknowledgement");
						}
					}
					return result;
				},
				release(error) {
					client.release(error);
				},
			};
		},
	});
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
				restoreEpoch: "test-epoch",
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
		delegation: { tablePrefix: "delegated", schema },
		resourceType: "document",
		table: "document",
		// Unqualified table: the hierarchy control profile must be explicit (never search_path).
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "document", id: String(row.id) },
				[{ type: "folder", id: String(row.parent_id) }],
				{ title: row.title },
			),
	};
	const tables = sharingTables(descriptor);
	const store = createPostgresPolicyStore({ executor, schema });
	const fencePolicy = createPostgresPolicyFence({ schema });
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	let externalCalls = 0;
	let principalHook: (() => Promise<void>) | undefined;
	const identity: TransactionalTenantIdentityResolver = {
		async resolvePrincipalInTransaction(input) {
			const resolved = await projection.identity.resolvePrincipalInTransaction(input);
			if (principalHook) await principalHook();
			return resolved;
		},
	};
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createPostgresProtectedWriteAdapter>;
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(
			"CREATE TABLE document (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, title text NOT NULL, parent_id text NOT NULL DEFAULT 'folder-a', PRIMARY KEY (tenant_id, id))",
		);
		await executor.query(
			"CREATE TABLE identity_projection (tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user', groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, id))",
		);
		await executor.query(
			"INSERT INTO identity_projection VALUES ('tenant', 'owner', true, 1, '[]', NULL), ('tenant', 'actor', true, 1, '[]', NULL)",
		);
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "protected" }),
		);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "protected" }),
		);
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy({
					...protectedWritePolicy,
					resources: {
						folder: { actions: ["read"] },
						document: { ...protectedWritePolicy.resources.document, parent: "folder" },
					},
					roles: {
						...protectedWritePolicy.roles,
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
						actions: { update: "document:update" },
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
					externalCalls++;
					throw new Error("External identity must not be used");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity must not be used");
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		authority = createPostgresProtectedWriteAdapter({
			delegatedWriteAuthority: { service: grantService, resolveAnchor: async () => undefined },
			delegatedAttempts,
			adapter,
			sharing,
			identity,
			environmentId: "test",
			authorityEpoch: "test-epoch",
			journalPrefix: "protected",
			maxLifetimeMs: 10_000,
		});
	}, 120_000);
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	const protectedJournal = createMutationJournal("protected");
	delegatedJournalScenarios(
		(work) =>
			withSerializableRetry(executor, async (tx) => {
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
							"UPDATE protected_receipt_v1 SET metadata='{}' WHERE scope_id=$1 AND idempotency_key=$2",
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
			authorityEpoch: "test-epoch",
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
		const before = journalStatements;
		const bounds = recoveryBounds;
		expect(
			await writer.resolveOutcomeForIntent(token, { ...intent, postVersion: "other" }),
		).toEqual({ status: "conflict" });
		expect(await writer.resolveOutcomeForIntent(token, intent)).toEqual({ status: "void" });
		expect(recoveryBounds).toBeGreaterThan(bounds);
		expect(journalStatements).toBeGreaterThan(before);
		expect(await writer.resolveOutcome(token)).toEqual({ status: "void" });
		await expect(retry()).rejects.toMatchObject({ code: "OUTCOME_VOID" });
		const control = hierarchyControlTables({ schema, prefix: "rolebook_control" });
		// A separate connection publishes the enrollment mark while the retry is admitting its lease.
		onLeaseAdmission = async () => {
			await executor.query(
				`INSERT INTO ${control.barrier} (tenant_id,revision,enrollment_lifecycle) VALUES ($1,1,1) ON CONFLICT(tenant_id) DO UPDATE SET enrollment_lifecycle=1`,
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
				`UPDATE ${control.barrier} SET enrollment_lifecycle=NULL WHERE tenant_id=$1`,
				[scope.tenantId],
			);
		}
		const digest = `sha256:${"a".repeat(64)}`;
		await executor.query(
			`INSERT INTO ${control.groupGraph} (tenant_id,profile_id,team_type,state,lifecycle_generation,lock_token,structural_allocator,bootstrap_descriptor,bootstrap_type,bootstrap_id,bootstrap_incarnation,policy_store_id,control_binding_id,normal_binding_id,control_configuration,identity_stability)
 VALUES($1,$2,'team','quarantined','1','1','0',$3,'admin','root','inc','store','control','normal',$3,'ids_never_reused')`,
			[scope.tenantId, control.profileId, digest],
		);
		try {
			const previous = journalStatements;
			await expect(retry()).rejects.toMatchObject({ code: "UNAVAILABLE" });
			expect(journalStatements).toBe(previous);
		} finally {
			await executor.query(`DELETE FROM ${control.groupGraph} WHERE tenant_id=$1`, [
				scope.tenantId,
			]);
		}
		expect(await writer.resolveOutcome(token)).toEqual({ status: "void" });
		expect(await authority.forScope({ ...scope, actor: owner }).resolveOutcome(token)).toEqual({
			status: "unavailable",
		});
	});
	async function fixture(roles: readonly string[] = ["editor"], wrongScope = false) {
		const id = crypto.randomUUID();
		await executor.query("INSERT INTO document VALUES ('tenant', $1, '1', 'before')", [id]);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		const incarnationId = String(
			(
				await executor.query(
					`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id = 'tenant' AND resource_id = $1`,
					[id],
				)
			).rows[0]?.incarnation_id,
		);
		const assignments = roles.map((role) => ({
			subject: actor,
			role,
			scope: { resource: { type: "document", id: wrongScope ? "other" : id }, appliesTo: "self" },
		}));
		await executor.query(
			"UPDATE identity_projection SET eligible = true, revision = revision + 1, assignments = $1::jsonb, expires_at = NULL, groups = '[]', attributes = '{}' WHERE id = 'actor'",
			[JSON.stringify(assignments)],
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
	async function ordinarySharing() {
		// Existing Sharing deliberately resolves before its mutation transaction, then uses its existing fences.
		const pointer = await store.readActivePointer();
		const version = required(await store.readVersion({ digest: required(pointer.digest) }));
		return createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy(JSON.parse(version.document)),
				resources: {
					document: {
						adapter,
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
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal(input) {
					return (await identity.resolvePrincipalInTransaction({ executor, ...input })).principal;
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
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
					? { sql: stmt.text, params: stmt.values }
					: new PgDialect().sqlToQuery(
							drizzleSql`UPDATE document SET title='after', version=${values[0]} WHERE tenant_id=${values[1]} AND id=${values[2]} AND version=${values[3]}`,
						);
			return (await guard.executor.query(compiled.sql, compiled.params as string[])).rowCount;
		};
		test(`${orm} compiled document update commits the exact token and rolls back when authority expires at seal`, async () => {
			for (const expire of [false, true]) {
				const intent = { ...(await fixture()), postVersion: nextResourceVersion() };
				if (expire)
					await executor.query(
						"UPDATE identity_projection SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE id='actor'",
					);
				let affected = 0;
				const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					affected = await compiledUpdate(guard, intent.postVersion);
					if (expire) await Bun.sleep(350);
					return { version: intent.postVersion };
				});
				if (expire) {
					await expect(work).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
					await unchanged(intent.resource.id, intent.idempotencyKey);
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
			principalHook = async () => {
				principalHook = undefined;
				await executor.query(
					"UPDATE identity_projection SET eligible=false,revision=revision+1 WHERE id='actor'",
				);
			};
			try {
				await expect(attempt()).rejects.toMatchObject({ code: "40001" });
			} finally {
				principalHook = undefined;
			}
			await expect(attempt()).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
			expect(entered).toBe(false);
			await unchanged(intent.resource.id, intent.idempotencyKey);
		});
	}
	async function update(guard: ProtectedUpdateGuard) {
		const result = await guard.executor.query(
			"UPDATE document SET version = '2', title = $1 WHERE tenant_id = 'tenant' AND id = $2 AND version = $3",
			[(guard.payload as { title: string }).title, guard.resource.ref.id, guard.resourceVersion],
		);
		expect(result.rowCount).toBe(1);
		return { version: "2" };
	}
	async function unchanged(id: string, key: string) {
		expect(
			(await executor.query("SELECT version, title FROM document WHERE id = $1", [id])).rows[0],
		).toEqual({ version: "1", title: "before" });
		expect(
			(await executor.query("SELECT * FROM protected_receipt_v1 WHERE idempotency_key = $1", [key]))
				.rows,
		).toHaveLength(0);
	}
	for (const sample of protectedWriteDecisionFixtures) {
		test(`66 ${sample.id}: canonical raw-update decision`, async () => {
			const intent = await fixture(sample.roles, sample.scopeId === "document-b");
			let called = false;
			const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				called = true;
				return update(guard);
			});
			if (sample.allowed) {
				const result = await work;
				expect(result.status).toBe("committed");
				expect(result.receipt.metadata.consistency.mode).toBe("consistentLocalSnapshot");
				expect(result.receipt.metadata.revisions.map((r) => r.domain)).toEqual([
					"policy",
					"tenantRoles",
					"sharing",
					"identityProjection",
				]);
				expect(
					(
						await executor.query("SELECT * FROM protected_outbox_v1 WHERE receipt_id = $1", [
							result.receipt.receiptId,
						])
					).rows,
				).toHaveLength(1);
			} else {
				await expect(work).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
				await unchanged(intent.resource.id, intent.idempotencyKey);
			}
			expect(called).toBe(sample.allowed);
			expect(externalCalls).toBe(0);
		});
	}
	test("durable replay never reruns callback and changed intent conflicts", async () => {
		const intent = await fixture();
		const scoped = authority.forScope(scope);
		const first = await scoped.withAuthorizedTransaction(intent, update);
		const second = await scoped.withAuthorizedTransaction(intent, async () => {
			throw new Error("must not replay callback");
		});
		expect(second.status).toBe("replayed");
		expect(second.receipt).toEqual(first.receipt);
		expect(await scoped.lookupReceipt(intent)).toEqual(first.receipt);
		await expect(
			scoped.withAuthorizedTransaction({ ...intent, payload: { title: "different" } }, update),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});
	test("callback failure and bad post-version roll back business and journal", async () => {
		for (const kind of ["throw", "postcondition"]) {
			const intent = await fixture();
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					if (kind === "throw") throw new Error("callback failure");
					await guard.executor.query("UPDATE document SET version = '3' WHERE id = $1", [
						intent.resource.id,
					]);
					return {};
				}),
			).rejects.toThrow();
			await unchanged(intent.resource.id, intent.idempotencyKey);
		}
	});
	test("nonprojected membership mutation is detected and rolled back", async () => {
		const intent = await fixture();
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				await update(guard);
				await guard.executor.query(
					`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', $1, 'user', 'unrelated', 'editor', clock_timestamp(), 'user', 'owner')`,
					[intent.resource.id],
				);
				return {};
			}),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("identity expiry crossing seal rolls back", async () => {
		const intent = await fixture();
		let called = false;
		await executor.query(
			"UPDATE identity_projection SET expires_at = clock_timestamp() + interval '100 milliseconds', revision = revision + 1 WHERE id = 'actor'",
		);
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				called = true;
				await update(guard);
				await guard.executor.query("SELECT pg_sleep(0.15)");
				return {};
			}),
		).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
		expect(called).toBe(true);
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("membership expiry crossing seal rolls back even when loaded with exact SQL", async () => {
		const intent = await fixture([]);
		await executor.query(
			`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ('tenant', $1, 'user', 'actor', 'editor', clock_timestamp(), 'user', 'owner', clock_timestamp() + interval '200 milliseconds')`,
			[intent.resource.id],
		);
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				await update(guard);
				await guard.executor.query("SELECT pg_sleep(0.25)");
				return {};
			}),
		).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("SQL-attested membership retains microseconds and original expiry after deletion", async () => {
		const intent = await fixture();
		const context = getPostgresAdapterAuthority(adapter);
		await executor
			.transaction({ isolationLevel: "serializable" }, async (tx) => {
				// One microsecond after BEGIN is SQL-live even when JavaScript rounds it to the same millisecond.
				await tx.query(
					`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ('tenant', $1, 'user', 'actor', 'blocked', transaction_timestamp(), 'user', 'owner', transaction_timestamp() + interval '1 microsecond')`,
					[intent.resource.id],
				);
				const loaded = required(
					await readAuthorizationAccessInTransaction(context, tx, {
						tenantId: "tenant",
						resourceId: intent.resource.id,
						requiredEligibleSubjects: [actor],
						requestingPrincipals: [actor],
					}),
				);
				expect(loaded.storage.memberships).toHaveLength(1);
				expect(loaded.evaluation.memberships[0]?.expiresAt).toBeUndefined();
				const clock = required((await tx.query("SELECT transaction_timestamp() AS at")).rows[0]).at;
				if (!(clock instanceof Date)) throw new Error("Expected database clock");
				const policy = await getPostgresPolicyAuthority(store).readInTransaction(tx, "tenant");
				const built = getVersionedTransactionRuntime(sharing).buildFromStoredState({
					...policy,
					tenantId: "tenant",
					evaluatedAt: clock.toISOString(),
				});
				const resolved = await projection.identity.resolvePrincipalInTransaction({
					executor: tx,
					tenantId: "tenant",
					subject: actor,
				});
				expect(
					evaluateLoadedAccess(
						built.runtime.access,
						scope,
						intent,
						resolved.principal,
						loaded.evaluation,
					).allowed,
				).toBe(false);

				await tx.query(`DELETE FROM ${tables.member} WHERE resource_id = $1`, [intent.resource.id]);
				await tx.query("SELECT pg_sleep(0.01)");
				await expect(sealAuthorizationAccess(tx, loaded.storage, 10_000)).rejects.toMatchObject({
					code: "CONSISTENCY_UNAVAILABLE",
				});
				// Explicitly throw because this test exercises the low-level seal helper directly.
				throw new Error("rollback precision fixture");
			})
			.catch((error) => {
				expect(error.message).toBe("rollback precision fixture");
			});
	});
	test("callback executor cannot escape into seal or a later invocation", async () => {
		const intent = await fixture();
		let escaped: ProtectedUpdateGuard["executor"] | undefined;
		await authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			escaped = guard.executor;
			return update(guard);
		});
		await expect(required(escaped).query("SELECT 1")).rejects.toThrow("detached");
	});
	test("v3: a fence of another schema with the same prefix and numbers, or a legacy fence, is not the store's issuer", () => {
		const construct = (fence: ReturnType<typeof createPostgresPolicyFence>) =>
			createPostgresProtectedWriteAdapter({
				adapter: createPostgresSharingAdapter({
					executor,
					resource: descriptor,
					fencePolicy: fence,
					lockEligibleSubjects: projection.lockEligibleSubjects,
					revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				}),
				sharing,
				identity,
				environmentId: "test",
				authorityEpoch: "test-epoch",
				journalPrefix: "protected",
			});
		// Equal prefix text and equal generation/revision numbers in a distinct schema: refused.
		expect(() => construct(createPostgresPolicyFence({ schema: `${schema}_other` }))).toThrow();
		// A legacy (search-path) fence has no known issuer: never equal, even on the same executor.
		expect(() => construct(createPostgresPolicyFence())).toThrow();
		// The captured, explicitly qualified same issuer is accepted: this definition opts no type
		// in, so a second adapter object over the same storage keeps the earlier construction rules
		// (the inheriting case is refused; see inheritance-contract.integration.test.ts).
		expect(() => construct(createPostgresPolicyFence({ schema }))).not.toThrow();
	});
	test("structural adapter and Sharing clones fail closed", () => {
		expect(() =>
			createPostgresProtectedWriteAdapter({
				adapter: { ...adapter },
				sharing,
				identity,
				environmentId: "test",
				authorityEpoch: "epoch",
				journalPrefix: "protected",
			}),
		).toThrow("original");
		expect(() =>
			createPostgresProtectedWriteAdapter({
				adapter,
				sharing: { ...sharing },
				identity,
				environmentId: "test",
				authorityEpoch: "epoch",
				journalPrefix: "protected",
			}),
		).toThrow("original");
	});
	function signal() {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}
	async function activated(digest: string) {
		const pointer = await store.readActivePointer();
		const at = new Date();
		return store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: {
				id: crypto.randomUUID(),
				action: "policy.activated",
				digest,
				actor: owner,
				occurredAt: at,
			},
		});
	}
	test("committed policy change after snapshot and before fence aborts without callback", async () => {
		const intent = await fixture();
		const original = await store.readActivePointer();
		const previous = required(await store.readVersion({ digest: required(original.digest) }));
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
				digest,
				actor: owner,
				occurredAt: at,
			},
		});
		let called = false;
		clockHook = async () => {
			clockHook = undefined;
			expect((await activated(digest)).status).toBe("activated");
		};
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "40001" });
			expect(called).toBe(false);
			await unchanged(intent.resource.id, intent.idempotencyKey);
		} finally {
			clockHook = undefined;
			await activated(required(original.digest));
		}
	});
	test("identity revision changed after resolve and before fence aborts", async () => {
		const intent = await fixture();
		let called = false;
		principalHook = async () => {
			principalHook = undefined;
			await executor.query(
				"UPDATE identity_projection SET eligible = false, revision = revision + 1 WHERE id = 'actor'",
			);
		};
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "40001" });
			expect(called).toBe(false);
			await unchanged(intent.resource.id, intent.idempotencyKey);
		} finally {
			principalHook = undefined;
		}
	});
	test("compatible policy locks allow two unrelated resources to reach callbacks together", async () => {
		const first = await fixture();
		const second = await fixture();
		// Both resources are authorized by independent resource memberships, not assignments overwritten by fixture().
		await executor.query(
			"UPDATE identity_projection SET assignments = '[]', revision = revision + 1 WHERE id = 'actor'",
		);
		for (const intent of [first, second])
			await executor.query(
				`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', $1, 'user', 'actor', 'editor', clock_timestamp(), 'user', 'owner')`,
				[intent.resource.id],
			);
		const both = signal();
		let count = 0;
		const run = (intent: typeof first) =>
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				count++;
				if (count === 2) both.resolve();
				await both.promise;
				return update(guard);
			});
		const results = await Promise.allSettled([run(first), run(second)]);
		expect(count).toBe(2);
		// Tiny fixture tables can produce legitimate SSI page/predicate conflicts at commit.
		// Both callbacks reaching the barrier proves policy SHARE locks do not serialize resources.
		expect(results.some((result) => result.status === "fulfilled")).toBe(true);
		for (let i = 0; i < results.length; i++) {
			const result = required(results[i]);
			if (result.status === "rejected") {
				expect(result.reason.code).toBe("40001");
				const intent = required([first, second][i]);
				await unchanged(intent.resource.id, intent.idempotencyKey);
			} else expect(result.value.status).toBe("committed");
		}
	});
	test("first tenant-role revision insertion after snapshot is fenced", async () => {
		const intent = await fixture();
		await executor.query("DELETE FROM rolebook_tenant_role_revision WHERE tenant_id = 'tenant'");
		await sharing.refresh();
		let called = false;
		clockHook = async () => {
			clockHook = undefined;
			const result = await sharing.customRoles.define({
				tenantId: "tenant",
				resourceType: "document",
				name: "custom:updater",
				template: "editor",
				rules: [{ effect: "allow", permission: "document:update" }],
				expectedRevision: "0",
				actor: owner,
			});
			expect(result.ok).toBe(true);
		};
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "40001" });
			expect(called).toBe(false);
			await unchanged(intent.resource.id, intent.idempotencyKey);
		} finally {
			clockHook = undefined;
		}
	});
	test("existing Sharing grant and revoke participate in protected updates", async () => {
		const intent = await fixture([]);
		const ordinary = await ordinarySharing();
		const ownerSharing = ordinary.forTenant({ tenantId: "tenant", actor: owner });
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
		const stale = await createSharingCore({ sharing: ordinary }).run({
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

		const entered = signal();
		const release = signal();
		const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			entered.resolve();
			await release.promise;
			return update(guard);
		});
		await entered.promise;
		let revoked = false;
		const revoke = ownerSharing
			.execute({
				kind: "revokeMember",
				resource: intent.resource,
				subject: actor,
				idempotencyKey: crypto.randomUUID(),
			})
			.then((result) => {
				revoked = true;
				return result;
			});
		// Observe the real resource-lock wait instead of assuming that starting a promise starts SQL.
		let blocked = false;
		for (let attempt = 0; attempt < 100; attempt++) {
			const rows = (
				await executor.query(
					"SELECT 1 FROM pg_stat_activity WHERE usename = current_user AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'",
				)
			).rows;
			if (rows.length > 0) {
				blocked = true;
				break;
			}
			await executor.query("SELECT pg_sleep(0.01)");
		}
		release.resolve();
		expect((await work).status).toBe("committed");
		expect(await revoke).toMatchObject({ ok: true });
		expect(blocked).toBe(true);
		expect(revoked).toBe(true);
		await expect(
			authority
				.forScope(scope)
				.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: crypto.randomUUID(), postVersion: "3" },
					update,
				),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
	});

	test("policy publisher waits behind an admitted protected write", async () => {
		const intent = await fixture();
		const original = await store.readActivePointer();
		const alternate = required(
			(await store.listVersions({ limit: 10 })).versions.find((v) => v.digest !== original.digest),
		);
		const entered = signal();
		const release = signal();
		const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			entered.resolve();
			await release.promise;
			return update(guard);
		});
		await entered.promise;
		const publish = activated(alternate.digest);
		let blocked = false;
		for (let attempt = 0; attempt < 100; attempt++) {
			const rows = (
				await executor.query(
					"SELECT 1 FROM pg_stat_activity WHERE usename = current_user AND wait_event_type = 'Lock' AND query LIKE '%policy_active%'",
				)
			).rows;
			if (rows.length) {
				blocked = true;
				break;
			}
			await executor.query("SELECT pg_sleep(0.01)");
		}
		release.resolve();
		try {
			expect((await work).status).toBe("committed");
			expect((await publish).status).toBe("activated");
			expect(blocked).toBe(true);
		} finally {
			await activated(required(original.digest));
		}
	});
	test("expired local identity fails before invoking callback", async () => {
		const intent = await fixture();
		await executor.query(
			"UPDATE identity_projection SET expires_at = clock_timestamp() - interval '1 second', revision = revision + 1 WHERE id = 'actor'",
		);
		let called = false;
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				called = true;
				return update(guard);
			}),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect(called).toBe(false);
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("caught nested transaction errors and outstanding callback queries still abort", async () => {
		for (const mode of ["nested", "outstanding"]) {
			const intent = await fixture();
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					if (mode === "nested") {
						try {
							await guard.executor.transaction({ isolationLevel: "serializable" }, async () => {});
						} catch {}
					} else void guard.executor.query("SELECT pg_sleep(0.03)");
					return {};
				}),
			).rejects.toThrow();
			await unchanged(intent.resource.id, intent.idempotencyKey);
		}
	});
	test("unknown commit outcome reconciles the durable receipt without rerunning business work", async () => {
		const intent = await fixture();
		const scoped = authority.forScope(scope);
		let calls = 0;
		loseCommitAcknowledgement = true;
		try {
			await expect(
				scoped.withAuthorizedTransaction(intent, async (guard) => {
					calls++;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "COMMIT_OUTCOME_UNKNOWN" });
		} finally {
			loseCommitAcknowledgement = false;
		}
		const receipt = required(await scoped.lookupReceipt(intent));
		expect(receipt.result).toEqual({ version: "2" });
		expect(
			(
				await scoped.withAuthorizedTransaction(intent, async (guard) => {
					calls++;
					return update(guard);
				})
			).status,
		).toBe("replayed");
		expect(calls).toBe(1);
		expect(
			(
				await executor.query("SELECT * FROM protected_outbox_v1 WHERE receipt_id = $1", [
					receipt.receiptId,
				])
			).rows,
		).toHaveLength(1);
	});
	test("group deny and absence-to-group change are fenced by the complete projection", async () => {
		const intent = await fixture();
		const group = { type: "team", id: "blocked-team" };
		await executor.query(
			`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', $1, 'team', 'blocked-team', 'blocked', clock_timestamp(), 'user', 'owner')`,
			[intent.resource.id],
		);
		principalHook = async () => {
			principalHook = undefined;
			await executor.query(
				"UPDATE identity_projection SET groups = $1::jsonb, revision = revision + 1 WHERE id = 'actor'",
				[JSON.stringify([group])],
			);
		};
		let called = false;
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "40001" });
		} finally {
			principalHook = undefined;
		}
		expect(called).toBe(false);
		await unchanged(intent.resource.id, intent.idempotencyKey);
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, update),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
	});
	test("group grant and revoke use fenced projection data", async () => {
		const intent = await fixture([]);
		const group = { type: "team", id: "editors" };
		await executor.query(
			`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', $1, 'team', 'editors', 'editor', clock_timestamp(), 'user', 'owner')`,
			[intent.resource.id],
		);
		await executor.query(
			"UPDATE identity_projection SET groups = $1::jsonb, revision = revision + 1 WHERE id = 'actor'",
			[JSON.stringify([group])],
		);
		expect((await authority.forScope(scope).withAuthorizedTransaction(intent, update)).status).toBe(
			"committed",
		);
		await executor.query(
			"UPDATE identity_projection SET groups = '[]', revision = revision + 1 WHERE id = 'actor'",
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
	test("callback identity, owner and ancestry mutations roll back", async () => {
		for (const change of ["identity", "owner", "ancestry"]) {
			const intent = await fixture();
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					if (change === "identity")
						await guard.executor.query(
							'UPDATE identity_projection SET groups = \'[{"type":"team","id":"new-team"}]\' WHERE id = \'actor\'',
						);
					if (change === "owner")
						await guard.executor.query(
							`UPDATE ${tables.owner} SET subject_id = 'actor' WHERE resource_id = $1`,
							[intent.resource.id],
						);
					if (change === "ancestry")
						await guard.executor.query("UPDATE document SET parent_id = 'folder-b' WHERE id = $1", [
							intent.resource.id,
						]);
					return {};
				}),
			).rejects.toThrow();
			await unchanged(intent.resource.id, intent.idempotencyKey);
		}
	});
	async function deleteResource(
		intent: Awaited<ReturnType<typeof fixture>>,
		expectedVersion = "1",
	) {
		const row = required(
			(
				await executor.query(
					"SELECT rolebook_sharing_revision::text AS revision FROM document WHERE id = $1",
					[intent.resource.id],
				)
			).rows[0],
		);
		return adapter.withLifecycleTransaction((tx) =>
			adapter.resourceDeletedInTransaction(tx, {
				tenantId: "tenant",
				resourceId: intent.resource.id,
				actor: owner,
				requiredEligibleSubjects: [owner],
				expectedResourceVersion: expectedVersion,
				expectedSharingRevision: String(row.revision),
				idempotencyKey: crypto.randomUUID(),
				idempotencyFingerprint: "delete-fixture",
				occurredAt: new Date(),
				async deleteResource(current) {
					const result = await current.query(
						"DELETE FROM document WHERE id = $1 AND version = $2",
						[intent.resource.id, expectedVersion],
					);
					return result.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		);
	}
	test("existing lifecycle delete/recreate cannot reuse prior incarnation authority or erase receipts", async () => {
		const intent = await fixture();
		const committed = await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		expect(await deleteResource(intent, "2")).toBe("applied");
		expect(await authority.forScope(scope).lookupReceipt(intent)).toEqual(committed.receipt);
		await executor.query(
			"INSERT INTO document (tenant_id, id, version, title) VALUES ('tenant', $1, '1', 'before')",
			[intent.resource.id],
		);
		expect(
			await adapter.initializeResource({
				tenantId: "tenant",
				resourceId: intent.resource.id,
				owner,
				actor: owner,
				occurredAt: new Date(),
			}),
		).toBe("applied");
		await expect(
			authority
				.forScope(scope)
				.withAuthorizedTransaction({ ...intent, idempotencyKey: crypto.randomUUID() }, update),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
	});
	test("lifecycle deletion committed after snapshot aborts protected write before callback", async () => {
		const intent = await fixture();
		let called = false;
		clockHook = async () => {
			clockHook = undefined;
			expect(await deleteResource(intent)).toBe("applied");
		};
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "40001" });
		} finally {
			clockHook = undefined;
		}
		expect(called).toBe(false);
		expect(await authority.forScope(scope).lookupReceipt(intent)).toBeUndefined();
	});
	test("concurrent reparent before resource lock cannot use the old ancestry snapshot", async () => {
		const intent = await fixture();
		let called = false;
		clockHook = async () => {
			clockHook = undefined;
			await executor.query(
				"UPDATE document SET parent_id = 'folder-b', version = '2' WHERE id = $1",
				[intent.resource.id],
			);
		};
		try {
			await expect(
				authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				}),
			).rejects.toMatchObject({ code: "40001" });
		} finally {
			clockHook = undefined;
		}
		expect(called).toBe(false);
		expect(await authority.forScope(scope).lookupReceipt(intent)).toBeUndefined();
	});
	test("caught SQL statement timeout still rolls back the callback and journal", async () => {
		const intent = await fixture();
		let calls = 0;
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				await update(guard);
				await guard.executor.query("SET LOCAL statement_timeout = '20ms'");
				try {
					await guard.executor.query("SELECT pg_sleep(0.1)");
				} catch {}
				return {};
			}),
		).rejects.toMatchObject({ code: "57014" });
		expect(calls).toBe(1);
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("callback deadline releases locks and detaches a later continuation", async () => {
		const intent = await fixture();
		const entered = signal();
		const release = signal();
		let late: Promise<unknown> | undefined;
		let aborted = false;
		const continued = signal();
		const bounded = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity,
			environmentId: "test",
			authorityEpoch: "test-epoch",
			journalPrefix: "protected",
			maxLifetimeMs: 1000,
		});
		const work = bounded.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			await update(guard);
			entered.resolve();
			await release.promise;
			aborted = guard.signal.aborted;
			late = guard.executor.query("SELECT 1");
			continued.resolve();
			return {};
		});
		const observed = work.catch((error) => error);
		await entered.promise;
		const error = await observed;
		expect(error.code).toBe("PROTECTED_WRITE_TIMEOUT");
		release.resolve();
		await continued.promise;
		expect(aborted).toBe(true);
		await expect(required(late)).rejects.toThrow("detached");
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("server idle timeout before callback deadline is observed without an uncaught client error", async () => {
		const intent = await fixture();
		const entered = signal();
		const release = signal();
		let late: Promise<unknown> | undefined;
		let aborted = false;
		const continued = signal();
		const bounded = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity,
			environmentId: "test",
			authorityEpoch: "test-epoch",
			journalPrefix: "protected",
			maxLifetimeMs: 1000,
		});
		const work = bounded.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			await update(guard);
			await guard.executor.query("SET LOCAL idle_in_transaction_session_timeout = '50ms'");
			entered.resolve();
			await release.promise;
			aborted = guard.signal.aborted;
			late = guard.executor.query("SELECT 1");
			continued.resolve();
			return {};
		});
		const observed = work.catch((error) => error);
		await entered.promise;
		const error = await observed;
		expect(error.code).toBe("PROTECTED_WRITE_TIMEOUT");
		release.resolve();
		await continued.promise;
		expect(aborted).toBe(true);
		await expect(required(late)).rejects.toThrow("detached");
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("absent membership granted through Sharing after snapshot cannot bypass the resource fence", async () => {
		const intent = await fixture([]);
		const ordinary = await ordinarySharing();
		let calls = 0;
		clockHook = async () => {
			clockHook = undefined;
			expect(
				await ordinary.forTenant({ tenantId: "tenant", actor: owner }).execute({
					kind: "grantRole",
					resource: intent.resource,
					subject: actor,
					role: "editor",
					idempotencyKey: crypto.randomUUID(),
				}),
			).toMatchObject({ ok: true });
		};
		try {
			const outcome = await authority
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					calls++;
					return update(guard);
				})
				.then(
					() => undefined,
					(error) => error,
				);
			// The existing writer advances the locked resource version: the stale snapshot must conflict.
			expect(outcome?.code).toBe("40001");
			expect(calls).toBe(0);
			expect(await authority.forScope(scope).lookupReceipt(intent)).toBeUndefined();
			expect(
				(await executor.query("SELECT title FROM document WHERE id = $1", [intent.resource.id]))
					.rows[0]?.title,
			).toBe("before");
		} finally {
			clockHook = undefined;
		}
		// A fresh snapshot sees the committed grant, and only this invocation performs business work.
		expect(
			(
				await authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
					calls++;
					return update(guard);
				})
			).status,
		).toBe("committed");
		expect(calls).toBe(1);
	});
	test("concurrent identical intents reconcile one durable receipt without duplicate business work", async () => {
		const intent = await fixture();
		const entered = signal();
		const release = signal();
		const secondSnapshot = signal();
		let calls = 0;
		const callback = async (guard: ProtectedUpdateGuard) => {
			calls++;
			entered.resolve();
			await release.promise;
			return update(guard);
		};
		const first = authority.forScope(scope).withAuthorizedTransaction(intent, callback);
		await entered.promise;
		clockHook = async () => {
			clockHook = undefined;
			secondSnapshot.resolve();
		};
		const second = authority.forScope(scope).withAuthorizedTransaction(intent, callback);
		const results = Promise.allSettled([first, second]);
		try {
			await secondSnapshot.promise;
		} finally {
			clockHook = undefined;
			release.resolve();
		}
		const outcomes = await results;
		expect(outcomes[0]?.status).toBe("fulfilled");
		expect(outcomes[1]?.status).toBe("rejected");
		if (outcomes[1]?.status === "rejected") expect(outcomes[1].reason.code).toBe("40001");
		expect(calls).toBe(1);
		const receipt = await authority.forScope(scope).lookupReceipt(intent);
		expect(receipt).toBeDefined();
		const replay = await authority.forScope(scope).withAuthorizedTransaction(intent, callback);
		expect(replay).toEqual({ status: "replayed", receipt: required(receipt) });
		expect(calls).toBe(1);
		expect(
			(
				await executor.query("SELECT version, title FROM document WHERE id = $1", [
					intent.resource.id,
				])
			).rows[0],
		).toEqual({ version: "2", title: "after" });
		expect(
			(
				await executor.query("SELECT * FROM protected_receipt_v1 WHERE idempotency_key = $1", [
					intent.idempotencyKey,
				])
			).rows,
		).toHaveLength(1);
		expect(
			(
				await executor.query("SELECT * FROM protected_outbox_v1 WHERE receipt_id = $1", [
					required(receipt).receiptId,
				])
			).rows,
		).toHaveLength(1);
	});
	test("negative infinite projection expiry is ineligible and undefined callback results roll back", async () => {
		const intent = await fixture();
		await executor.query(
			"UPDATE identity_projection SET expires_at = '-infinity', revision = revision + 1 WHERE id = 'actor'",
		);
		const principal = await projection.identity.resolvePrincipalInTransaction({
			executor,
			tenantId: "tenant",
			subject: actor,
		});
		expect(principal.principal.eligible).toBe(false);
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			expect(
				await projection.lockEligibleSubjects({
					executor: tx,
					tenantId: "tenant",
					subjects: [actor],
				}),
			).toBe(false);
		});
		let calls = 0;
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				return update(guard);
			}),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect(calls).toBe(0);
		await unchanged(intent.resource.id, intent.idempotencyKey);
		await executor.query(
			"UPDATE identity_projection SET expires_at = NULL, revision = revision + 1 WHERE id = 'actor'",
		);
		await expect(
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				await update(guard);
			}),
		).rejects.toThrow("callback must return JSON");
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});

	test("concurrent idempotency key on different resources commits only one outcome", async () => {
		const first = await fixture();
		const second = { ...(await fixture()), idempotencyKey: first.idempotencyKey };
		await executor.query(
			"UPDATE identity_projection SET assignments = '[]', revision = revision + 1 WHERE id = 'actor'",
		);
		for (const intent of [first, second])
			await executor.query(
				`INSERT INTO ${tables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', $1, 'user', 'actor', 'editor', clock_timestamp(), 'user', 'owner')`,
				[intent.resource.id],
			);
		const both = signal();
		let calls = 0;
		const run = (intent: typeof first) =>
			authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
				calls++;
				if (calls === 2) both.resolve();
				await both.promise;
				return update(guard);
			});
		const results = await Promise.allSettled([run(first), run(second)]);
		expect(calls).toBe(2);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		for (const [index, result] of results.entries()) {
			if (result.status === "rejected") {
				expect(["23505", "40001"]).toContain(result.reason.code);
				const intent = required([first, second][index]);
				expect(
					(await executor.query("SELECT version FROM document WHERE id = $1", [intent.resource.id]))
						.rows[0]?.version,
				).toBe("1");
				await expect(authority.forScope(scope).lookupReceipt(intent)).rejects.toMatchObject({
					code: "IDEMPOTENCY_CONFLICT",
				});
			}
		}
		expect(
			(
				await executor.query("SELECT * FROM protected_receipt_v1 WHERE idempotency_key = $1", [
					first.idempotencyKey,
				])
			).rows,
		).toHaveLength(1);
	});
	test("receipt recovery remains bound to actor and tenant", async () => {
		const intent = await fixture();
		await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		expect(
			await authority.forScope({ ...scope, actor: owner }).lookupReceipt(intent),
		).toBeUndefined();
		expect(
			await authority.forScope({ ...scope, tenantId: "other" }).lookupReceipt(intent),
		).toBeUndefined();
	});
	test("journal migration rejects incompatible schemas on repeat", async () => {
		await executor.query(
			"ALTER TABLE protected_outbox_v1 ALTER COLUMN claim_generation DROP DEFAULT",
		);
		try {
			await expect(
				applyPostgresMigrations(
					executor,
					createProtectedWriteMigrations({ tablePrefix: "protected" }),
					{ attempts: 1 },
				),
			).rejects.toThrow("defaults are incompatible");
		} finally {
			await executor.query(
				"ALTER TABLE protected_outbox_v1 ALTER COLUMN claim_generation SET DEFAULT 0",
			);
		}
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "protected" }),
		);
	});
	test("real SQL deadlock does not replay the protected callback", async () => {
		const intent = await fixture();
		await executor.query("CREATE TABLE IF NOT EXISTS lock_probe (id integer PRIMARY KEY)");
		await executor.query("INSERT INTO lock_probe VALUES (1), (2) ON CONFLICT DO NOTHING");
		const held = signal();
		const firstLocked = signal();
		let calls = 0;
		const other = executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await tx.query("SELECT id FROM lock_probe WHERE id = 2 FOR UPDATE");
			held.resolve();
			await firstLocked.promise;
			await tx.query("SELECT id FROM lock_probe WHERE id = 1 FOR UPDATE");
		});
		await held.promise;
		const work = authority.forScope(scope).withAuthorizedTransaction(intent, async (guard) => {
			calls++;
			await update(guard);
			await guard.executor.query("SELECT id FROM lock_probe WHERE id = 1 FOR UPDATE");
			firstLocked.resolve();
			await guard.executor.query("SELECT id FROM lock_probe WHERE id = 2 FOR UPDATE");
			return {};
		});
		const results = await Promise.allSettled([work, other]);
		expect(calls).toBe(1);
		expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
		for (const result of results)
			if (result.status === "rejected") expect(result.reason.code).toBe("40P01");
		if (results[0]?.status === "rejected")
			await unchanged(intent.resource.id, intent.idempotencyKey);
		else expect(await authority.forScope(scope).lookupReceipt(intent)).toBeDefined();
	});
	test("resource lock wait is bounded without invoking or retrying callback", async () => {
		const intent = await fixture();
		const held = signal();
		const release = signal();
		let called = false;
		const blocker = executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await tx.query("SELECT id FROM document WHERE id = $1 FOR UPDATE", [intent.resource.id]);
			held.resolve();
			await release.promise;
		});
		await held.promise;
		const bounded = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity,
			environmentId: "test",
			authorityEpoch: "test-epoch",
			journalPrefix: "protected",
			maxLifetimeMs: 100,
		});
		try {
			const error = await bounded
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					called = true;
					return update(guard);
				})
				.then(
					() => undefined,
					(reason) => reason,
				);
			expect(["PROTECTED_WRITE_TIMEOUT", "55P03", "57014"]).toContain(error?.code);
			expect(called).toBe(false);
		} finally {
			release.resolve();
			await blocker;
		}
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
	test("projection adapter reports complete groups/attributes and rejects stale or foreign facts", async () => {
		await fixture();
		await executor.query(
			'UPDATE identity_projection SET groups = \'[{"type":"team","id":"editors"}]\', attributes = \'{"suspended":false}\', revision = revision + 1 WHERE id = \'actor\'',
		);
		const initial = await projection.identity.resolvePrincipalInTransaction({
			executor,
			tenantId: "tenant",
			subject: actor,
		});
		expect(initial.principal.subject.attributes).toEqual({ suspended: false });
		expect(initial.principal.groups).toEqual([{ type: "team", id: "editors" }]);
		const facts = required(initial.principal.authorizationFacts);
		expect(initial.revisions[0]?.revision).toBe(facts[0]?.values.revision);
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			expect(
				await projection.lockEligibleSubjects({
					executor: tx,
					tenantId: "tenant",
					subjects: [owner, actor],
				}),
			).toBe(true);
			expect(
				await projection.revalidateAuthorizationFacts({ executor: tx, tenantId: "tenant", facts }),
			).toBe(true);
		});
		await executor.query(
			"UPDATE identity_projection SET attributes = '{\"suspended\":true}' WHERE id = 'actor'",
		);
		expect(
			await projection.revalidateAuthorizationFacts({ executor, tenantId: "tenant", facts }),
		).toBe("conflict");
		expect(
			await projection.revalidateAuthorizationFacts({ executor, tenantId: "other", facts }),
		).toBe(false);
		const absent = await projection.identity.resolvePrincipalInTransaction({
			executor,
			tenantId: "tenant",
			subject: { type: "user", id: "missing" },
		});
		expect(absent.principal.eligible).toBe(false);
		expect(
			await projection.lockEligibleSubjects({
				executor,
				tenantId: "tenant",
				subjects: [{ type: "user", id: "missing" }],
			}),
		).toBe(false);
		await executor.query("UPDATE identity_projection SET groups = '{}' WHERE id = 'actor'");
		await expect(
			projection.identity.resolvePrincipalInTransaction({
				executor,
				tenantId: "tenant",
				subject: actor,
			}),
		).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
	});
	test("journal migration rejects cascades and missing receipt uniqueness", async () => {
		const fk = required(
			(
				await executor.query(
					"SELECT conname FROM pg_constraint WHERE conrelid = 'protected_outbox_v1'::regclass AND contype = 'f'",
				)
			).rows[0],
		).conname;
		if (typeof fk !== "string" || !/^[a-z0-9_]+$/.test(fk))
			throw new Error("Invalid fixture constraint");
		await executor.query(`ALTER TABLE protected_outbox_v1 DROP CONSTRAINT ${fk}`);
		await executor.query(
			"ALTER TABLE protected_outbox_v1 ADD CONSTRAINT wrong_fk FOREIGN KEY (environment_id, receipt_id) REFERENCES protected_receipt_v1(environment_id, receipt_id) ON DELETE CASCADE",
		);
		try {
			await expect(
				applyPostgresMigrations(
					executor,
					createProtectedWriteMigrations({ tablePrefix: "protected" }),
					{ attempts: 1 },
				),
			).rejects.toThrow("foreign keys are incompatible");
		} finally {
			await executor.query("ALTER TABLE protected_outbox_v1 DROP CONSTRAINT wrong_fk");
		}
		const unique = required(
			(
				await executor.query(
					"SELECT conname FROM pg_constraint WHERE conrelid = 'protected_receipt_v1'::regclass AND contype = 'u'",
				)
			).rows[0],
		).conname;
		if (typeof unique !== "string" || !/^[a-z0-9_]+$/.test(unique))
			throw new Error("Invalid fixture constraint");
		await executor.query(`ALTER TABLE protected_receipt_v1 DROP CONSTRAINT ${unique}`);
		try {
			await expect(
				applyPostgresMigrations(
					executor,
					createProtectedWriteMigrations({ tablePrefix: "protected" }),
					{ attempts: 1 },
				),
			).rejects.toThrow("unique identity is incompatible");
		} finally {
			await executor.query(
				"ALTER TABLE protected_receipt_v1 ADD UNIQUE (environment_id, receipt_id)",
			);
			await executor.query(
				"ALTER TABLE protected_outbox_v1 ADD FOREIGN KEY (environment_id, receipt_id) REFERENCES protected_receipt_v1(environment_id, receipt_id)",
			);
		}
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "protected" }),
		);
	});
	test("public outbox worker delivers committed events with environment-bound lease acknowledgement", async () => {
		const intent = await fixture();
		const result = await authority.forScope(scope).withAuthorizedTransaction(intent, update);
		const worker = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: "protected",
			environmentId: "test",
		});
		const claims = await worker.claim({ limit: 1000, leaseMs: 10000 });
		const event = required(claims.find((claim) => claim.eventId === result.receipt.receiptId));
		expect(event.kind).toBe("protected.update.committed");
		expect(await worker.acknowledge({ ...event.deliveryToken, environmentId: "other" })).toBe(
			false,
		);
		expect(await worker.acknowledge(event.deliveryToken)).toBe(true);
		expect(await worker.acknowledge(event.deliveryToken)).toBe(false);
	});
	test("captured scope and complete intent cannot change while SQL is pending", async () => {
		const intent = await fixture();
		const original = structuredClone(intent);
		const rawScope = { tenantId: "tenant", actor: { ...actor } };
		const scoped = authority.forScope(rawScope);
		const work = scoped.withAuthorizedTransaction(intent, update);
		rawScope.actor.id = "owner";
		rawScope.tenantId = "other";
		intent.payload.title = "mutated";
		intent.action = "missing";
		intent.resource.id = crypto.randomUUID();
		intent.postVersion = "999";
		expect((await work).status).toBe("committed");
		expect(
			(
				await executor.query("SELECT version, title FROM document WHERE id = $1", [
					original.resource.id,
				])
			).rows[0],
		).toEqual({ version: "2", title: "after" });
		expect(await authority.forScope(scope).lookupReceipt(original)).toBeDefined();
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
	// Last in this suite on purpose: it enrolls the shared tenant, after which no flat protected
	// write may run there.
	test("R6: an enrolled tenant refuses protected writes before the callback, with no effect", async () => {
		const intent = await fixture();
		// A receipt committed while the tenant is still flat (v1 on the flat route).
		const historic = await fixture();
		const committed = await authority.forScope(scope).withAuthorizedTransaction(historic, update);
		expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 1 });
		await withSerializableRetry(executor, (tx) =>
			enrollHierarchyTenant(
				postgresHierarchySession(
					tx,
					hierarchyControlTables({ schema, prefix: "rolebook_control" }),
				),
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
				testDoubleEnrollmentPolicy(
					hierarchyControlTables({ schema, prefix: "rolebook_control" }).profileId,
					"1",
					"0",
					{ tx, tables: hierarchyControlTables({ schema, prefix: "rolebook_control" }) },
				),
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
		const admission = hierarchyControlTables({ schema, prefix: "rolebook_control" }).admission;
		await executor.query(
			`UPDATE ${admission} SET state = 'active', inheriting_types = $1 WHERE tenant_id = 'tenant'`,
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
		await unchanged(intent.resource.id, intent.idempotencyKey);
	});
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("Missing test fixture value");
	return value;
}

// ---------------------------------------------------------------------------------------------
// C2 (enrolled protected writes): ACTIVE-ENROLLED NON-INHERITING raw callback and ONE managed
// update. Each case builds
// its own isolated schema: a genuine C1 control activation (enroll → inventory → activate), the
// command-created chain workspace w1 → folder f1 → document d1 (owner alice), and a protected
// adapter whose GENERIC identity resolver is hostile (any call fails the case). `document` is made
// non-inheriting by a test-owned admission update. A second, PORTLESS deployment (adapters without
// the internal inherited read configuration) serves the C2-R1 refusals and the flat control on the
// flat tenant `t2`. Inherited scopes, delegation and enrolled delete/move/batch remain refused
// (their later extension is still mandatory).
// ---------------------------------------------------------------------------------------------

const c2Suite = postgresTestUrl ? describe : describe.skip;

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

/** The protected `update` action (owner role `document_owner` grants `document:manage`). */
const c2Config = (type: string, adapter: unknown) => ({
	...c2SharingConfig(type, adapter),
	actions: { read: `${type}:read`, update: `${type}:manage` },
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

async function c2EnrolledFixture() {
	if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
	const tenant = "t1";
	const flatTenant = "t2";
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `rb_c2_${suffix}`;
	const admin = new Bun.SQL({ url: postgresTestUrl, max: 1 });
	const q = (text: string, values: unknown[] = []) => admin.unsafe(text, values as never);
	await q(`CREATE SCHEMA "${schema}"`);
	// r5: the policy-store/catalog migrations below are unqualified DDL; this admin session resolves
	// them into the fixture schema (the c2Pool's own search_path option is unchanged).
	await q(`SET search_path TO "${schema}", pg_catalog`);
	for (const type of [...C2_TYPES, "tenant_admin"])
		await q(`CREATE TABLE "${schema}"."${type}" (workspace_id text NOT NULL, id text NOT NULL,
  version text NOT NULL, incarnation text NOT NULL DEFAULT '1', title text NOT NULL DEFAULT '',
  parent_id text, PRIMARY KEY (workspace_id, id))`);
	await q(`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	const descriptors = Object.fromEntries(
		C2_TYPES.map((type) => [
			type,
			{
				resourceType: type,
				table: [schema, type] as const,
				sharingTablePrefix: `c2${type.slice(0, 2)}_${suffix}`,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type, id: String(row.id) }, c2Ancestors(type, row), {
						title: row.title,
					}),
			},
		]),
	) as unknown as Record<
		(typeof C2_TYPES)[number],
		Parameters<typeof createResourceSharingMigrations>[0]
	>;
	for (const type of C2_TYPES)
		for (const migration of createResourceSharingMigrations(descriptors[type]))
			await q(migration.sql);
	const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
	const controlTables = hierarchyControlTables(profile);
	const policyStoreConfig = Object.freeze({ schema, tablePrefix: "rolebook" });
	const bootstrap = createPostgresBootstrapIntegrity({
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
	const c2Pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog`,
	});
	const trace = tracePool(c2Pool);
	/**
	 * TEST-ONLY result seam: once armed, after the write clock query (`pg_current_snapshot()::text AS
	 * snapshot_id`) each result of a statement matching `match` — skipping the first `skip` — has
	 * every row passed to `mutate` (`once`: only the first such result). Every other result is
	 * untouched. Used for the clock pin and the first-party re-resolve mismatch. `observe`, when
	 * given, sees every post-clock statement with a copy of its UNMODIFIED rows before `match` runs.
	 */
	let resultSeam:
		| {
				clockSeen: boolean;
				skip: number;
				fired: number;
				readonly once: boolean;
				readonly observe?: (sql: string, rows: readonly Record<string, unknown>[]) => void;
				readonly match: (sql: string) => boolean;
				readonly mutate: (row: Record<string, unknown>) => void;
		  }
		| undefined;
	let resultSeamFired = 0;
	const tracedConnect = c2Pool.connect.bind(c2Pool) as () => Promise<{
		query: (...args: unknown[]) => unknown;
	}>;
	const seamed = new WeakSet<object>();
	(c2Pool as unknown as { connect: () => Promise<unknown> }).connect = async () => {
		const client = await tracedConnect();
		if (!seamed.has(client)) {
			seamed.add(client);
			const query = client.query.bind(client);
			client.query = (async (text: unknown, values?: unknown) => {
				const result = (await query(text, values)) as { rows: Record<string, unknown>[] };
				const seam = resultSeam;
				if (typeof text === "string" && seam) {
					if (!seam.clockSeen) {
						if (text.includes("pg_current_snapshot()::text AS snapshot_id")) seam.clockSeen = true;
					} else {
						seam.observe?.(text, JSON.parse(JSON.stringify(result.rows ?? [])));
						if (seam.match(text)) {
							if (seam.skip > 0) seam.skip -= 1;
							else {
								for (const row of result.rows) seam.mutate(row);
								resultSeamFired += 1;
								if (seam.once) resultSeam = undefined;
							}
						}
					}
				}
				return result;
			}) as typeof client.query;
		}
		return client;
	};
	const c2Executor = createPgExecutor(c2Pool);
	await applyPostgresMigrations(c2Executor, createProtectedWriteMigrations({ tablePrefix: "c2p" }));
	const setIdentity = (
		tenantId: string,
		id: string,
		/** `[role, scopeType, scopeId, appliesTo?]`; `appliesTo` defaults to `"self"` (r8). */
		assignments: readonly (readonly [string, string, string, ("self" | "descendants")?])[],
		expiresAt: string | null = null,
	) =>
		q(
			`INSERT INTO "${schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, true, 1, $3::text::jsonb, '[]'::jsonb, '{}'::jsonb, $4::timestamptz)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET revision = "${schema}".identity_projection.revision + 1,
  assignments = EXCLUDED.assignments, expires_at = EXCLUDED.expires_at`,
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
				expiresAt,
			],
		);
	await setIdentity(tenant, "alice", [
		["tenant_operator", "tenant_admin", "admin"],
		// r8: the workspace grant is descendant-scoped so `space_admin` reaches the folder/document
		// hierarchy (creating d1 under f1); the tenant-operator grant stays self-scoped.
		["space_admin", "workspace", "w1", "descendants"],
	]);
	await setIdentity(tenant, "bob", []);
	// The flat tenant's baseline identity has NO local assignments (the owner row authorizes the
	// legacy flat path). r9: the held route transitions install t2's self-scoped operator only
	// inside their own write window, before public enrollment. The ordinary application bootstrap
	// row below is not a hierarchy route mark: t2 still has no A/H/barrier row, so it stays flat.
	await setIdentity(flatTenant, "alice", []);
	await q(
		`INSERT INTO "${schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
		[tenant],
	);
	await q(
		`INSERT INTO "${schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
		[flatTenant],
	);
	const c2Store = createPostgresPolicyStore({ executor: c2Executor, schema });
	expect(await c2Publish(c2Store, c2Policy)).toMatchObject({ status: "activated" });
	const generation = hierarchyCommandConfigurationGeneration(
		"config-1",
		bindHierarchyCommandConfiguration(
			c2Policy,
			Object.fromEntries(C2_TYPES.map((type) => [type, c2Config(type, {})])) as never,
			c2CommandMap as never,
		),
	);
	const c2Projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	/** One deployment of the three adapters and their Sharing; `port` binds the C2 read config. */
	/**
	 * The GENERIC adapter fences of the ported deployment count their calls: the enrolled route must
	 * use only the bound issuer's own fences (F5 fresh-authorization proof).
	 */
	let genericFenceCalls = 0;
	const countingFences = {
		lockEligibleSubjects: (async (input: never) => {
			genericFenceCalls += 1;
			return c2Projection.lockEligibleSubjects(input);
		}) as typeof c2Projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: (async (input: never) => {
			genericFenceCalls += 1;
			return c2Projection.revalidateAuthorizationFacts(input);
		}) as typeof c2Projection.revalidateAuthorizationFacts,
	};
	const deploy = async (port: boolean) => {
		const adapters = Object.fromEntries(
			C2_TYPES.map((type) => {
				const created = createPostgresSharingAdapter({
					executor: c2Executor,
					resource: descriptors[type],
					fencePolicy: createPostgresPolicyFence({ schema }),
					lockEligibleSubjects: port
						? countingFences.lockEligibleSubjects
						: c2Projection.lockEligibleSubjects,
					revalidateAuthorizationFacts: port
						? countingFences.revalidateAuthorizationFacts
						: c2Projection.revalidateAuthorizationFacts,
				});
				if (port)
					configurePostgresAdapterHierarchyReads(created, {
						authorityEpoch: C2_EPOCH,
						configurationGeneration: generation,
						identity: c2Projection.identity,
						fences: c2Projection,
						bootstrap,
					});
				return [type, created];
			}),
		) as Record<(typeof C2_TYPES)[number], ReturnType<typeof createPostgresSharingAdapter>>;
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: c2Policy,
				resources: Object.fromEntries(
					C2_TYPES.map((type) => [type, c2Config(type, adapters[type])]),
				) as never,
			}),
			identity: c2Remote,
			invitationTokens: createHmacInvitationTokens(c2InvitationKey),
			policyStore: c2Store,
		});
		return { adapters, sharing };
	};
	const primary = await deploy(true);
	const portless = await deploy(false);
	const control = createPostgresHierarchyControl({
		sharing: primary.sharing,
		policy: c2Policy,
		commands: c2CommandMap,
		bootstrap,
		authorityEpoch: C2_EPOCH,
		configurationGeneration: generation,
	} as never);
	const operations = postgresHierarchyControlOperations(control);
	if (!operations) throw new Error("missing control operations");
	const as = (id: string) => control.forTenant({ tenantId: tenant, actor: c2User(id) });
	expect(await as("alice").enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
		status: "enrolled",
	});
	expect(await operations.runInventoryBatch(tenant)).toEqual({ status: "complete" });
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
						`INSERT INTO "${schema}"."${type}" (workspace_id, id, version, title, parent_id) VALUES ($1, $2, 'v1', 'before', $3)`,
						[tenant, id, parent?.id ?? null],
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
		q(`UPDATE ${controlTables.admission} SET inheriting_types = $1 WHERE tenant_id = $2`, [
			JSON.stringify(types),
			tenant,
		]);
	// Test-owned admission state: `document` is enrolled but NOT inheriting (the C2 slice).
	await setInheriting(["folder", "workspace"]);
	const documentTables = sharingTables(descriptors.document);
	// The FLAT tenant t2: a document owned by alice, written directly (no hierarchy state), under its
	// ORDINARY application parents workspace w1 → folder f1 (r10). Application lineage is not
	// enrollment: no Sharing owner/member row is added for either ancestor.
	await q(
		`INSERT INTO "${schema}".workspace (workspace_id, id, version, title, parent_id) VALUES ($1, 'w1', 'v1', 'before', NULL)`,
		[flatTenant],
	);
	await q(
		`INSERT INTO "${schema}".folder (workspace_id, id, version, title, parent_id) VALUES ($1, 'f1', 'v1', 'before', 'w1')`,
		[flatTenant],
	);
	await q(
		`INSERT INTO "${schema}".document (workspace_id, id, version, title, parent_id) VALUES ($1, 'd1', 'v1', 'before', 'f1')`,
		[flatTenant],
	);
	await q(
		`INSERT INTO ${documentTables.owner} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ($1, 'd1', 'user', 'alice', now(), 'user', 'alice')`,
		[flatTenant],
	);
	let genericCalls = 0;
	const hostile: TransactionalTenantIdentityResolver = {
		async resolvePrincipalInTransaction() {
			genericCalls += 1;
			throw new Error("the generic identity resolver must never run on the enrolled route");
		},
	};
	const managed = {
		target: {
			schema,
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
			schema,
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
		options: {
			readonly deployment?: typeof primary;
			readonly identity?: TransactionalTenantIdentityResolver;
			readonly authorityEpoch?: string;
			readonly maxLifetimeMs?: number;
		} = {},
	) =>
		createPostgresProtectedWriteAdapter({
			adapter: (options.deployment ?? primary).adapters.document,
			sharing: (options.deployment ?? primary).sharing,
			identity: options.identity ?? hostile,
			environmentId: "c2",
			authorityEpoch: options.authorityEpoch ?? C2_EPOCH,
			journalPrefix: "c2p",
			...(options.maxLifetimeMs !== undefined ? { maxLifetimeMs: options.maxLifetimeMs } : {}),
			managed,
			managedMove,
		});
	const authority = makeAuthority();
	/** The PORTLESS protected adapter: real generic identity (flat route), no C2 port. */
	const portlessAuthority = makeAuthority({
		deployment: portless,
		identity: c2Projection.identity,
	});
	const incarnation = async (tenantId = tenant, id = "d1") =>
		String(
			(
				await q(
					`SELECT incarnation_id FROM ${documentTables.owner} WHERE tenant_id = $1 AND resource_id = $2`,
					[tenantId, id],
				)
			)[0]?.incarnation_id,
		);
	const intent = async (overrides: Record<string, unknown> = {}, tenantId = tenant) => ({
		resource: c2Ref("document", "d1"),
		action: "update",
		incarnationId: await incarnation(tenantId),
		idempotencyKey: crypto.randomUUID(),
		payload: { title: "after" },
		postVersion: "v2",
		...overrides,
	});
	const document = async (tenantId = tenant) =>
		(await q(
			`SELECT version, title FROM "${schema}".document WHERE workspace_id = $1 AND id = 'd1'`,
			[tenantId],
		)) as { version: string; title: string }[];
	const update = async (guard: ProtectedUpdateGuard) => {
		const result = await guard.executor.query(
			`UPDATE "${schema}".document SET version = 'v2', title = 'after' WHERE workspace_id = $1 AND id = $2 AND version = $3`,
			[tenant, guard.resource.ref.id, guard.resourceVersion],
		);
		expect(result.rowCount).toBe(1);
		return { version: "v2" };
	};
	const journalRows = async (tenantId = tenant) =>
		q(
			`SELECT idempotency_key, operation, scope_id, metadata FROM c2p_receipt_v1 WHERE scope_id = $1 ORDER BY idempotency_key`,
			[tenantId],
		);
	const quarantine = () =>
		q(
			`UPDATE ${controlTables.admission} SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row', quarantine_type = 'document', quarantine_id = 'd1' WHERE tenant_id = $1`,
			[tenant],
		);
	/** A live membership row of `subject` on d1 expiring at `expiresSql` (database clock). */
	const addMembership = (subject: string, expiresSql: string) =>
		q(
			`INSERT INTO ${documentTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, 'd1', 'user', $2, 'viewer', now(), 'user', 'alice', ${expiresSql})`,
			[tenant, subject],
		);
	const mark = () => trace.statements.length;
	const since = (at: number) => trace.statements.slice(at).map((entry) => entry.text.trim());
	const isLookup = (sql: string) => sql.startsWith("SELECT operation, payload_digest, receipt_id");
	const isTargetLock = (sql: string) =>
		sql.includes("FOR UPDATE") && sql.includes(`"${schema}"."document"`);
	const isWriteStart = (sql: string) => sql.includes("set_config('statement_timeout'");
	const isRouteProbe = (sql: string) => sql.includes("AS enrolled");
	/**
	 * G1 race seam: `action` runs strictly AFTER the preliminary read's COMMIT has RESOLVED — the
	 * next `BEGIN` on the pool is the protected write's, issued only once the preliminary read
	 * settled — and BEFORE that write's `BEGIN` is sent. Returns the recorded order.
	 */
	const beforeWrite = (action: () => Promise<void>) => {
		const order: string[] = [];
		let stage = 0;
		trace.hook = async (text) => {
			const sql = text.trim();
			if (stage === 0 && isRouteProbe(sql)) {
				stage = 1;
				order.push("preliminary-probe");
			} else if (stage === 1 && sql === "COMMIT") {
				stage = 2;
				order.push("preliminary-commit");
			} else if (stage === 2 && sql.startsWith("BEGIN")) {
				stage = 3;
				trace.hook = undefined;
				order.push("write-begin-held");
				await action();
				order.push("write-begin-released");
			}
		};
		return order;
	};
	const close = async () => {
		await c2Pool.end();
		await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		await admin.close();
	};
	return {
		q,
		schema,
		tenant,
		flatTenant,
		controlTables,
		documentTables,
		folderTables: sharingTables(descriptors.folder),
		workspaceTables: sharingTables(descriptors.workspace),
		trace,
		authority,
		portlessAuthority,
		makeAuthority,
		scope: { tenantId: tenant, actor: c2User("alice") },
		flatScope: { tenantId: flatTenant, actor: c2User("alice") },
		intent,
		document,
		update,
		journalRows,
		quarantine,
		addMembership,
		setInheriting,
		setIdentity,
		armResultSeam: (seam: {
			readonly skip?: number;
			readonly once: boolean;
			readonly observe?: (sql: string, rows: readonly Record<string, unknown>[]) => void;
			readonly match: (sql: string) => boolean;
			readonly mutate: (row: Record<string, unknown>) => void;
		}) => {
			resultSeamFired = 0;
			resultSeam = { clockSeen: false, fired: 0, skip: seam.skip ?? 0, ...seam };
		},
		resultSeamFired: () => resultSeamFired,
		disarmResultSeam: () => {
			resultSeam = undefined;
		},
		genericFenceCalls: () => genericFenceCalls,
		store: c2Store,
		projection: c2Projection,
		generation,
		bootstrap,
		beforeWrite,
		isRouteProbe,
		genericCalls: () => genericCalls,
		mark,
		since,
		isLookup,
		isTargetLock,
		isWriteStart,
		executor: c2Executor,
		/** The fixture's real C1 hierarchy control and its operations (r7 held transition). */
		control,
		create,
		operations,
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

c2Suite("C2 enrolled non-inheriting protected writes (PostgreSQL)", () => {
	test("C2 callback: active enrolled non-inheriting write commits a schema-2 receipt; generic identity, eligibility lock and fact fence unused while the bound issuer's fences run; replay is verbatim", async () => {
		const f = await c2EnrolledFixture();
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
			// Hostile/unused generic authority: resolver, eligibility lock and fact fence.
			expect(f.genericCalls()).toBe(0);
			expect(f.genericFenceCalls()).toBe(fencesBefore);
			// The bound first-party issuer's own E/I fence ran in the write (identity row FOR SHARE).
			const statements = f.since(at);
			const write = statements.findIndex(f.isWriteStart);
			expect(
				statements
					.slice(write)
					.some((sql) => sql.includes("identity_projection") && sql.includes("FOR SHARE")),
			).toBe(true);
			const metadata = first.receipt.metadata as HierarchyAuthorizationDecisionMetadata;
			expect(metadata).toMatchObject({
				schemaVersion: 2,
				scopeId: f.tenant,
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
			expect(JSON.stringify(metadata)).not.toContain('"hierarchyRevision"');
			expect(await f.document()).toEqual([{ version: "v2", title: "after" }]);
			expect((await f.journalRows())[0]?.metadata).toMatchObject({ schemaVersion: 2 });
			let replayCalled = false;
			const replay = await f.authority
				.forScope(f.scope)
				.withAuthorizedTransaction(intent, async () => {
					replayCalled = true;
					return { version: "v3" };
				});
			expect(replay).toEqual({ status: "replayed", receipt: first.receipt });
			expect(replayCalled).toBe(false);
			expect(await f.authority.forScope(f.scope).lookupReceipt(intent)).toEqual(first.receipt);
			expect(f.genericCalls()).toBe(0);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 managed single update: enrolled non-inheriting update commits schema 2 and replays verbatim", async () => {
		const f = await c2EnrolledFixture();
		try {
			const { payload: _payload, ...base } = await f.intent();
			const input = { ...base, expectedVersion: "v1", patch: { title: "managed" } };
			const first = await f.authority.forScope(f.scope).withManagedUpdate(input);
			expect(first.status).toBe("committed");
			expect(first.receipt.metadata).toMatchObject({ schemaVersion: 2, scopeId: f.tenant });
			expect(await f.document()).toEqual([{ version: "v2", title: "managed" }]);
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
	}, 25_000);

	test("C2-R2 managed-row fidelity: the enrolled managed update evaluates the locked managed-load row with no second generic resource read", async () => {
		const f = await c2EnrolledFixture();
		try {
			const { payload: _payload, ...base } = await f.intent();
			const at = f.mark();
			const committed = await f.authority
				.forScope(f.scope)
				.withManagedUpdate({ ...base, expectedVersion: "v1", patch: { title: "managed" } });
			expect(committed.status).toBe("committed");
			const statements = f.since(at);
			const write = statements.findIndex(f.isWriteStart);
			const managedLoad = statements.findIndex(
				(sql, index) =>
					index > write &&
					sql.includes(`FROM ONLY "${f.schema}"."document"`) &&
					sql.includes("FOR UPDATE"),
			);
			expect(managedLoad).toBeGreaterThan(write);
			// The generic adapter resource read (`… LIMIT 1`) never runs after the managed load.
			const genericRead = (sql: string) =>
				sql.includes(`"${f.schema}"."document"`) &&
				sql.endsWith("LIMIT 1") &&
				!sql.includes("FOR UPDATE");
			expect(statements.slice(managedLoad).some(genericRead)).toBe(false);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 denial and rollback: a denied callback, a denied managed update, a failing callback and a postcondition failure leave no effect and no J", async () => {
		const f = await c2EnrolledFixture();
		try {
			const bob = f.authority.forScope({ tenantId: f.tenant, actor: c2User("bob") });
			await expect(bob.withAuthorizedTransaction(await f.intent(), f.update)).rejects.toMatchObject(
				{
					code: "PROTECTED_WRITE_DENIED",
				},
			);
			const { payload: _payload, ...base } = await f.intent();
			await expect(
				bob.withManagedUpdate({ ...base, expectedVersion: "v1", patch: { title: "denied" } }),
			).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
			await expect(
				f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), async (guard) => {
					await f.update(guard);
					throw new Error("callback failed after its effect");
				}),
			).rejects.toThrow("callback failed after its effect");
			await expect(
				f.authority
					.forScope(f.scope)
					.withAuthorizedTransaction(await f.intent(), async () => ({ version: "v2" })),
			).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
			expect(f.genericCalls()).toBe(0);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R2 exact rows: a matching expiring membership seals; a membership, expiry or owner change by the callback fails the postcondition and rolls back", async () => {
		const f = await c2EnrolledFixture();
		try {
			await f.addMembership("alice", "now() + interval '1 hour'");
			const sealed = await f.authority
				.forScope(f.scope)
				.withAuthorizedTransaction(await f.intent(), f.update);
			expect(sealed.status).toBe("committed");
			await f.q(
				`UPDATE "${f.schema}".document SET version = 'v1', title = 'before' WHERE workspace_id = $1 AND id = 'd1'`,
				[f.tenant],
			);
			const journalBefore = (await f.journalRows()).length;
			for (const [name, change] of [
				[
					"expiry shortened by one microsecond",
					`UPDATE ${f.documentTables.member} SET expires_at = expires_at - interval '1 microsecond' WHERE tenant_id = $1 AND resource_id = 'd1' AND subject_id = 'alice'`,
				],
				[
					"membership added",
					`INSERT INTO ${f.documentTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ($1, 'd1', 'user', 'bob', 'viewer', now(), 'user', 'alice')`,
				],
				[
					"owner row changed",
					`UPDATE ${f.documentTables.owner} SET created_by_id = 'mallory' WHERE tenant_id = $1 AND resource_id = 'd1'`,
				],
			] as const) {
				const error = await c2Refusal(
					f.authority
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), async (guard) => {
							const result = await f.update(guard);
							await guard.executor.query(change, [f.tenant]);
							return result;
						}),
				);
				expect({ name, code: (error as { code?: unknown }).code }).toEqual({
					name,
					code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
				});
			}
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect((await f.journalRows()).length).toBe(journalBefore);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R7 seal-time expiry: a membership live at evaluation that expires before the seal refuses AT the seal after the callback/effect ran, and rolls back", async () => {
		const f = await c2EnrolledFixture();
		try {
			// Live at the write's read point, expired before its seal (the callback outlasts it).
			await f.addMembership("alice", "clock_timestamp() + interval '1500 milliseconds'");
			const membership = async () =>
				f.q(
					`SELECT role, expires_at::text AS expires_at FROM ${f.documentTables.member} WHERE tenant_id = $1 AND resource_id = 'd1' AND subject_id = 'alice'`,
					[f.tenant],
				);
			const before = await membership();
			let entered = false;
			let effected = false;
			const error = await c2Refusal(
				f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), async (guard) => {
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
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
			expect(await membership()).toEqual(before);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R4 post-state: an H revision or chain-link change by the callback fails the postcondition and rolls back", async () => {
		const f = await c2EnrolledFixture();
		try {
			for (const [name, change] of [
				[
					"H revision",
					`UPDATE ${f.controlTables.hierarchyTenant} SET revision = revision + 1 WHERE tenant_id = $1`,
				],
				[
					"target link revision",
					`UPDATE ${f.controlTables.link} SET link_revision = link_revision + 1 WHERE tenant_id = $1 AND resource_id = 'd1'`,
				],
			] as const) {
				const error = await c2Refusal(
					f.authority
						.forScope(f.scope)
						.withAuthorizedTransaction(await f.intent(), async (guard) => {
							const result = await f.update(guard);
							await guard.executor.query(change, [f.tenant]);
							return result;
						}),
				);
				expect({ name, code: (error as { code?: unknown }).code }).toEqual({
					name,
					code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
				});
			}
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R4 typed negatives: not_enrolled and an adapter epoch mismatch refuse before R with no callback, effect or J", async () => {
		const f = await c2EnrolledFixture();
		try {
			let called = false;
			const callback = async () => {
				called = true;
				return { version: "v2" };
			};
			await f.q(
				`UPDATE ${f.controlTables.admission} SET enrolled_types = '["folder","workspace"]' WHERE tenant_id = $1`,
				[f.tenant],
			);
			let at = f.mark();
			await expect(
				f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "not_enrolled" });
			expect(f.since(at).some(f.isTargetLock)).toBe(false);
			await f.q(
				`UPDATE ${f.controlTables.admission} SET enrolled_types = '["document","folder","workspace"]' WHERE tenant_id = $1`,
				[f.tenant],
			);
			at = f.mark();
			await expect(
				f
					.makeAuthority({ authorityEpoch: "epoch-other" })
					.forScope(f.scope)
					.withAuthorizedTransaction(await f.intent(), callback),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "epoch_mismatch" });
			expect(f.since(at).some(f.isTargetLock)).toBe(false);
			expect(called).toBe(false);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R4 serialization: a serialization failure on the enrolled route is typed serialization_conflict and rolls back", async () => {
		const f = await c2EnrolledFixture();
		try {
			let lookups = 0;
			f.trace.hook = async (text) => {
				// The write transaction's in-write lookup (the second lookup of this call).
				if (f.isLookup(text.trim()) && ++lookups === 2) {
					f.trace.hook = undefined;
					throw Object.assign(new Error("could not serialize access"), { code: "40001" });
				}
			};
			await expect(
				f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), f.update),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "serialization_conflict" });
			expect(lookups).toBe(2);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 clock: a hierarchy-session instant that differs from the captured write clock is typed corrupt with no callback, effect or J", async () => {
		const f = await c2EnrolledFixture();
		try {
			let called = false;
			f.armResultSeam({
				once: true,
				match: (sql) => sql.includes("to_char(transaction_timestamp()") && sql.includes("AS at"),
				mutate: (row) => {
					row.at = "2000-01-01T00:00:00.000Z";
				},
			});
			await expect(
				f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), async () => {
					called = true;
					return { version: "v2" };
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
			expect(f.resultSeamFired()).toBe(1);
			expect(called).toBe(false);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			f.disarmResultSeam();
			await f.close();
		}
	}, 25_000);

	test("C2 write order: one-snapshot preliminary probe+gate+J, then T0/B/A/H, no-lock gate, J, canonical R (target before bootstrap), G/T and E/I", async () => {
		const f = await c2EnrolledFixture();
		try {
			const at = f.mark();
			expect(
				(await f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), f.update))
					.status,
			).toBe("committed");
			const entries = f.trace.statements.slice(at).map((entry) => ({
				sql: entry.text.trim(),
				client: entry.client,
			}));
			const statements = entries.map((entry) => entry.sql);
			const index = (predicate: (sql: string) => boolean, from = 0) =>
				statements.findIndex((sql, i) => i >= from && predicate(sql));
			// Preliminary read: probe, gate and J lookup inside ONE transaction on ONE client.
			const preliminaryBegin = index((sql) => sql.startsWith("BEGIN"));
			const preliminaryProbe = index(f.isRouteProbe, preliminaryBegin);
			const preliminaryLookup = index(f.isLookup, preliminaryProbe);
			const preliminaryCommit = index((sql) => sql === "COMMIT", preliminaryProbe);
			expect(preliminaryBegin).toBeGreaterThan(-1);
			expect(preliminaryLookup).toBeGreaterThan(preliminaryProbe);
			expect(preliminaryCommit).toBeGreaterThan(preliminaryLookup);
			const preliminaryClient = entries[preliminaryBegin]?.client;
			for (const i of [preliminaryProbe, preliminaryLookup, preliminaryCommit])
				expect(entries[i]?.client).toBe(preliminaryClient);
			// No pool-level J lookup: every lookup runs inside a BEGIN … COMMIT/ROLLBACK of its client.
			const open = new Map<number, boolean>();
			for (const entry of entries) {
				if (entry.sql.startsWith("BEGIN")) open.set(entry.client, true);
				else if (entry.sql === "COMMIT" || entry.sql === "ROLLBACK") open.set(entry.client, false);
				else if (f.isLookup(entry.sql)) expect(open.get(entry.client)).toBe(true);
			}
			// The write: T0, B S, A S, H S, the no-lock gate, J, then R, G/T and E/I.
			const t0 = index(f.isWriteStart, preliminaryCommit);
			const barrier = index((sql) => sql.includes("rolebook_control_tenant_writer_barrier"), t0);
			const admission = index(
				(sql) => sql.includes("rolebook_control_hierarchy_admission") && sql.includes("FOR SHARE"),
				barrier,
			);
			const hRow = index(
				(sql) => sql.includes("rolebook_control_hierarchy_tenant") && sql.includes("FOR SHARE"),
				admission,
			);
			const gate = index((sql) => sql.includes("rolebook_control_hierarchy_admission"), hRow + 1);
			const lookup = index(f.isLookup, gate);
			const target = index(f.isTargetLock, lookup);
			const bootstrap = index(
				(sql) => sql.includes('"tenant_admin"') && sql.includes("FOR SHARE"),
				lookup,
			);
			const policyLock = index(
				(sql) =>
					sql.includes('"rolebook_') &&
					!sql.includes("rolebook_control") &&
					sql.includes("FOR SHARE"),
				Math.max(target, bootstrap),
			);
			const identityFence = index(
				(sql) => sql.includes("identity_projection") && sql.includes("FOR SHARE"),
				policyLock,
			);
			expect(t0).toBeGreaterThan(preliminaryCommit);
			expect(barrier).toBeGreaterThan(t0);
			expect(admission).toBeGreaterThan(barrier);
			expect(hRow).toBeGreaterThan(admission);
			expect(gate).toBeGreaterThan(hRow);
			expect(lookup).toBeGreaterThan(gate);
			// Canonical R: JSON(["document","d1"]) sorts before JSON(["tenant_admin","admin"]).
			expect(target).toBeGreaterThan(lookup);
			expect(bootstrap).toBeGreaterThan(target);
			expect(policyLock).toBeGreaterThan(bootstrap);
			expect(identityFence).toBeGreaterThan(policyLock);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 callback read: the initial enrolled decision uses the locked target row; the post-effect read observes the callback version", async () => {
		const f = await c2EnrolledFixture();
		try {
			const at = f.mark();
			const committed = await f.authority
				.forScope(f.scope)
				.withAuthorizedTransaction(await f.intent(), f.update);
			expect(committed.status).toBe("committed");
			expect(await f.document()).toEqual([{ version: "v2", title: "after" }]);
			const statements = f.since(at);
			const write = statements.findIndex(f.isWriteStart);
			const targetLock = statements.findIndex((sql, index) => index > write && f.isTargetLock(sql));
			const callbackUpdate = statements.findIndex(
				(sql, index) =>
					index > targetLock &&
					sql.startsWith("UPDATE") &&
					sql.includes(`"${f.schema}".document`) &&
					sql.includes("SET version = 'v2'"),
			);
			const genericRead = (sql: string) =>
				sql.includes(`"${f.schema}"."document"`) &&
				sql.endsWith("LIMIT 1") &&
				!sql.includes("FOR UPDATE");
			const refreshed = statements.findIndex(
				(sql, index) => index > callbackUpdate && genericRead(sql),
			);
			const receipt = statements.findIndex(
				(sql, index) => index > refreshed && sql.includes('INSERT INTO "c2p_receipt_v1"'),
			);
			expect(targetLock).toBeGreaterThan(write);
			expect(callbackUpdate).toBeGreaterThan(targetLock);
			// The decision read consumes the FOR UPDATE row. No unlocked document substitute before the callback.
			expect(statements.slice(targetLock + 1, callbackUpdate).some(genericRead)).toBe(false);
			// The post-effect read is a later current-row read, before the receipt insert.
			expect(refreshed).toBeGreaterThan(callbackUpdate);
			expect(receipt).toBeGreaterThan(refreshed);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 v4 race: preliminary read misses and COMMITS, then a concurrent same-key protected call commits J and the target is deleted, before the writer's BEGIN; the writer returns that J after its gate and before R", async () => {
		const f = await c2EnrolledFixture();
		try {
			const intent = await f.intent();
			let committed:
				| Awaited<ReturnType<ReturnType<typeof f.authority.forScope>["withAuthorizedTransaction"]>>
				| undefined;
			const order = f.beforeWrite(async () => {
				committed = await f.authority.forScope(f.scope).withAuthorizedTransaction(intent, f.update);
				await f.q(`DELETE FROM "${f.schema}".document WHERE workspace_id = $1 AND id = 'd1'`, [
					f.tenant,
				]);
			});
			let called = false;
			const at = f.mark();
			const replayed = await f.authority
				.forScope(f.scope)
				.withAuthorizedTransaction(intent, async () => {
					called = true;
					return { version: "v9" };
				});
			expect(order).toEqual([
				"preliminary-probe",
				"preliminary-commit",
				"write-begin-held",
				"write-begin-released",
			]);
			expect(committed?.status).toBe("committed");
			expect(committed?.receipt.metadata).toMatchObject({ schemaVersion: 2 });
			expect(replayed).toEqual({ status: "replayed", receipt: required(committed).receipt });
			expect(called).toBe(false);
			const statements = f.since(at);
			let lastLookup = -1;
			for (const [i, sql] of statements.entries()) if (f.isLookup(sql)) lastLookup = i;
			expect(lastLookup).toBeGreaterThan(-1);
			expect(statements.slice(lastLookup).some(f.isTargetLock)).toBe(false);
			expect((await f.journalRows()).length).toBe(1);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 v4 race with a failing current gate: the J committed after the preliminary COMMIT is never returned or disclosed", async () => {
		const f = await c2EnrolledFixture();
		try {
			const intent = await f.intent();
			const order = f.beforeWrite(async () => {
				await f.authority.forScope(f.scope).withAuthorizedTransaction(intent, f.update);
				await f.quarantine();
			});
			const error = await c2Refusal(
				f.authority.forScope(f.scope).withAuthorizedTransaction(intent, f.update),
			);
			expect(order).toEqual([
				"preliminary-probe",
				"preliminary-commit",
				"write-begin-held",
				"write-begin-released",
			]);
			expect(error).toBeInstanceOf(HierarchyUnavailableError);
			expect(error).toMatchObject({ reason: "quarantined" });
			await expect(f.authority.forScope(f.scope).lookupReceipt(intent)).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "quarantined",
			});
			expect((await f.journalRows()).length).toBe(1);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 stored schema: a v1 row and a v2 row in the enrolled tenant decode by their OWN version and return verbatim after the current gate", async () => {
		const f = await c2EnrolledFixture();
		try {
			const journal = createMutationJournal("c2p");
			const recordFor = async (
				intent: Awaited<ReturnType<typeof f.intent>>,
				metadata: unknown,
				sealedAt: string,
			) => {
				const receipt = {
					receiptId: crypto.randomUUID(),
					result: { version: "v2" },
					metadata: metadata as never,
					sealedAt,
				};
				await withSerializableRetry(f.executor, (tx) =>
					journal.record(
						tx,
						{
							environmentId: "c2",
							scopeId: f.tenant,
							actorType: "user",
							actorId: "alice",
							idempotencyKey: intent.idempotencyKey,
							operation: "protected.update.v1",
							payloadDigest: protectedIntentDigest(intent),
						},
						{ ...receipt, events: [] },
					),
				);
				return receipt;
			};
			const v1Metadata = {
				schemaVersion: 1,
				scopeId: f.tenant,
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
			const v1 = await recordFor(v1Intent, v1Metadata, "2026-11-14T00:00:01.000Z");
			const committed = await f.authority
				.forScope(f.scope)
				.withAuthorizedTransaction(await f.intent(), f.update);
			const v2Intent = await f.intent();
			const v2 = await recordFor(v2Intent, committed.receipt.metadata, committed.receipt.sealedAt);
			let called = false;
			const noCallback = async () => {
				called = true;
				return { version: "v9" };
			};
			const scoped = f.authority.forScope(f.scope);
			expect(await scoped.lookupReceipt(v1Intent)).toMatchObject({
				receiptId: v1.receiptId,
				metadata: v1Metadata,
			});
			expect(await scoped.withAuthorizedTransaction(v1Intent, noCallback)).toMatchObject({
				status: "replayed",
				receipt: { receiptId: v1.receiptId, metadata: { schemaVersion: 1 } },
			});
			expect(await scoped.lookupReceipt(v2Intent)).toMatchObject({
				receiptId: v2.receiptId,
				metadata: { schemaVersion: 2 },
			});
			expect(called).toBe(false);
			await f.quarantine();
			await expect(scoped.lookupReceipt(v1Intent)).rejects.toMatchObject({
				reason: "quarantined",
			});
			await expect(scoped.lookupReceipt(v2Intent)).rejects.toMatchObject({
				reason: "quarantined",
			});
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 inheriting callback commits schema 2; enrolled delete and move still refuse before lookup, R, or effect", async () => {
		const f = await c2EnrolledFixture();
		try {
			const scoped = f.authority.forScope(f.scope);
			await f.setInheriting(["document", "folder", "workspace"]);
			const committed = await scoped.withAuthorizedTransaction(await f.intent(), f.update);
			expect(committed.status).toBe("committed");
			expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2, scopeId: f.tenant });
			expect(f.genericCalls()).toBe(0);
			expect(await f.document()).toEqual([{ version: "v2", title: "after" }]);
			await f.setInheriting(["folder", "workspace"]);
			const { payload: _payload, postVersion: _post, ...base } = await f.intent();
			const folderIncarnation = async (id: string) =>
				String(
					(
						await f.q(
							`SELECT incarnation_id FROM ${f.folderTables.owner} WHERE tenant_id = $1 AND resource_id = $2`,
							[f.tenant, id],
						)
					)[0]?.incarnation_id,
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
					sourceParent: { id: "f1", incarnationId: await folderIncarnation("f1"), version: "v1" },
					destinationParent: {
						id: "f2",
						incarnationId: await folderIncarnation("f2"),
						version: "v1",
					},
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			const held = f.since(at);
			expect(held.some(f.isLookup)).toBe(false);
			expect(held.some(f.isTargetLock)).toBe(false);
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
			expect(await f.document()).toEqual([{ version: "v3", title: "batch" }]);
			expect(await f.journalRows()).toHaveLength(2);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R1 no port: an enrolled tenant refuses all five receipt facades, replays, fresh writes and held kinds `enrolled` before any journal read or effect", async () => {
		const f = await c2EnrolledFixture();
		try {
			const intent = await f.intent();
			const committed = await f.authority
				.forScope(f.scope)
				.withAuthorizedTransaction(intent, f.update);
			expect(committed.receipt.metadata).toMatchObject({ schemaVersion: 2 });
			await f.q(
				`UPDATE "${f.schema}".document SET version = 'v1', title = 'before' WHERE workspace_id = $1 AND id = 'd1'`,
				[f.tenant],
			);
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
			expect(statements.some(f.isTargetLock)).toBe(false);
			expect(called).toBe(false);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect((await f.journalRows()).length).toBe(1);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2-R4 flat control: the raw callback on a flat tenant (no control profile rows) needs no port, performs no preliminary journal lookup, keeps the caller spelling and returns v1 with legacy replay/lookup", async () => {
		const f = await c2EnrolledFixture();
		try {
			// Flat-profile-absent: t2 has no writer barrier or admission row at all.
			expect(
				await f.q(
					`SELECT tenant_id FROM ${f.controlTables.barrier} WHERE tenant_id = $1 UNION ALL SELECT tenant_id FROM ${f.controlTables.admission} WHERE tenant_id = $1`,
					[f.flatTenant],
				),
			).toEqual([]);
			const scoped = f.portlessAuthority.forScope(f.flatScope);
			const intent = await f.intent({}, f.flatTenant);
			let guardMetadata: ProtectedUpdateGuard["metadata"] | undefined;
			const at = f.mark();
			const first = await scoped.withAuthorizedTransaction(intent, async (guard) => {
				guardMetadata = guard.metadata;
				const result = await guard.executor.query(
					`UPDATE "${f.schema}".document SET version = 'v2', title = 'after' WHERE workspace_id = $1 AND id = 'd1' AND version = $2`,
					[f.flatTenant, guard.resourceVersion],
				);
				expect(result.rowCount).toBe(1);
				return { version: "v2" };
			});
			expect(first.status).toBe("committed");
			expect(first.receipt.metadata.schemaVersion).toBe(1);
			expect(guardMetadata?.schemaVersion).toBe(1);
			const statements = f.since(at);
			const write = statements.findIndex(f.isWriteStart);
			expect(write).toBeGreaterThan(-1);
			expect(statements.slice(0, write).some(f.isRouteProbe)).toBe(true);
			expect(statements.slice(0, write).some(f.isLookup)).toBe(false);
			expect(statements.slice(write).some(f.isLookup)).toBe(true);
			// r12: an exact plain-array projection (cardinality, scope and nested schema version).
			const rows = Array.from(await f.journalRows(f.flatTenant), ({ scope_id, metadata }) => ({
				scope_id,
				metadata: { schemaVersion: (metadata as { schemaVersion?: unknown }).schemaVersion },
			}));
			expect(rows).toEqual([{ scope_id: f.flatTenant, metadata: { schemaVersion: 1 } }]);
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
	}, 25_000);
	test("R5 ported facades: delete, move and batch lookups pass the current gate and then use exact-intent journal semantics", async () => {
		const f = await c2EnrolledFixture();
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
			expect(statements.some(f.isTargetLock)).toBe(false);
			expect((await f.journalRows()).length).toBe(1);
			expect(await scoped.lookupReceipt(intent)).toEqual(committed.receipt);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("F2 current-gated lookup: epoch mismatch and a non-enrolled type disclose nothing; an inheriting type returns the stored receipt after the gate", async () => {
		const f = await c2EnrolledFixture();
		try {
			const journal = createMutationJournal("c2p");
			const v1Intent = await f.intent();
			await withSerializableRetry(f.executor, (tx) =>
				journal.record(
					tx,
					{
						environmentId: "c2",
						scopeId: f.tenant,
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
							scopeId: f.tenant,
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
			await f.q(
				`UPDATE ${f.controlTables.admission} SET enrolled_types = '["folder","workspace"]' WHERE tenant_id = $1`,
				[f.tenant],
			);
			for (const intent of [v1Intent, v2Intent])
				await expect(f.authority.forScope(f.scope).lookupReceipt(intent)).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "not_enrolled",
				});
			await f.q(
				`UPDATE ${f.controlTables.admission} SET enrolled_types = '["document","folder","workspace"]' WHERE tenant_id = $1`,
				[f.tenant],
			);
			const refused = f.since(at);
			expect(refused.some(f.isLookup)).toBe(false);
			expect(refused.some(f.isTargetLock)).toBe(false);
			await f.setInheriting(["document", "folder", "workspace"]);
			expect(await f.authority.forScope(f.scope).lookupReceipt(v1Intent)).toMatchObject({
				metadata: { schemaVersion: 1 },
			});
			expect(await f.authority.forScope(f.scope).lookupReceipt(v2Intent)).toMatchObject({
				metadata: { schemaVersion: 2 },
			});
			expect((await f.journalRows()).length).toBe(2);
			await f.setInheriting(["folder", "workspace"]);
			expect(await f.authority.forScope(f.scope).lookupReceipt(v1Intent)).toMatchObject({
				metadata: { schemaVersion: 1 },
			});
		} finally {
			await f.close();
		}
	}, 25_000);

	test("C2 final batch seal: an ancestor membership expiry between the item seals and the final seal rolls back effect, receipt and outbox", async () => {
		const f = await c2EnrolledFixture();
		try {
			await f.q(
				`INSERT INTO ${f.folderTables.member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, 'f1', 'user', 'alice', 'viewer', now(), 'user', 'alice', clock_timestamp() + interval '6 seconds')`,
				[f.tenant],
			);
			let seals = 0;
			f.trace.hook = async (sql) => {
				if (!sql.includes("clock_timestamp() AS at") || !sql.includes("unnest($1::text[])")) return;
				seals += 1;
				// Item seal, then the item's repeated seal, then the one final batch timestamp.
				if (seals === 3) await c2Sleep(7_000);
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
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
			expect(await f.q("SELECT event_id FROM c2p_outbox_v1")).toEqual([]);
		} finally {
			f.trace.hook = undefined;
			await f.close();
		}
	}, 30_000);

	test("C2 standalone lookup: an enrolled gate returns the stored receipt; a refused gate reads no journal", async () => {
		const f = await c2EnrolledFixture();
		try {
			const early = createPostgresProtectedWriteReceipts({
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
			const receipts = createPostgresProtectedWriteReceipts({
				receiptRoute: f.authority.receiptRoute(),
			});
			const isOutcome = (sql: string) =>
				sql.startsWith("SELECT receipt_id, result, metadata, sealed_at");
			const at = f.mark();
			expect(
				await receipts.forScope(f.scope).lookup({ idempotencyKey: intent.idempotencyKey }),
			).toEqual(committed.receipt);
			const success = f.since(at);
			const gate = success.findIndex((sql) => sql.includes("rolebook_control_hierarchy_admission"));
			const outcome = success.findIndex(isOutcome);
			expect(gate).toBeGreaterThan(-1);
			expect(outcome).toBeGreaterThan(gate);
			expect(success.some(f.isLookup)).toBe(false);
			const mismatched = createPostgresProtectedWriteReceipts({
				receiptRoute: f.makeAuthority({ authorityEpoch: "epoch-other" }).receiptRoute(),
			});
			const refusedAt = f.mark();
			await expect(
				mismatched.forScope(f.scope).lookup({ idempotencyKey: intent.idempotencyKey }),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "epoch_mismatch" });
			await f.q(
				`UPDATE ${f.controlTables.admission} SET enrolled_types = '["folder","workspace"]' WHERE tenant_id = $1`,
				[f.tenant],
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
	}, 25_000);

	test("C2 v3 batch receipt: floor 2 stays metadata v2; floor 3 records ordered per-target evidence; reverse order replays; a past validUntil still returns the stored receipt", async () => {
		const f = await c2EnrolledFixture();
		try {
			await f.create("document", "d2", c2Ref("folder", "f2"));
			const emoji = "\uD83D\uDE00";
			const tilde = "\uFF5E";
			await f.create("document", emoji, c2Ref("folder", "f1"));
			await f.create("document", tilde, c2Ref("folder", "f2"));
			const incarnation = async (id: string) =>
				String(
					(
						await f.q(
							`SELECT incarnation_id FROM ${f.documentTables.owner} WHERE tenant_id = $1 AND resource_id = $2`,
							[f.tenant, id],
						)
					)[0]?.incarnation_id,
				);
			const item = async (id: string, expected: string, post: string, title: string) => ({
				resource: c2Ref("document", id),
				action: "update",
				incarnationId: await incarnation(id),
				postVersion: post,
				expectedVersion: expected,
				patch: { title },
			});
			const scoped = f.authority.forScope(f.scope);
			const versions = () =>
				f.q(
					`SELECT id, version FROM "${f.schema}".document WHERE workspace_id = $1 AND id IN ('d1', 'd2') ORDER BY id`,
					[f.tenant],
				);
			const at = f.mark();
			expect(() =>
				scoped.withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: [
						{
							resource: c2Ref("document", "d1"),
							action: "update",
							incarnationId: "x",
							postVersion: "v2",
							expectedVersion: "v1",
							patch: { title: "dup" },
						},
						{
							resource: c2Ref("document", "d1"),
							action: "update",
							incarnationId: "x",
							postVersion: "v2",
							expectedVersion: "v1",
							patch: { title: "dup" },
						},
					],
				}),
			).toThrow("Duplicate batch resource");
			expect(() =>
				scoped.withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: Array.from({ length: 33 }, (_, index) => ({
						resource: c2Ref("document", `x${index}`),
						action: "update",
						incarnationId: "x",
						postVersion: "v2",
						expectedVersion: "v1",
						patch: { title: "nope" },
					})),
				}),
			).toThrow("1 to 32 updates");
			expect(f.since(at)).toEqual([]);
			expect(await versions()).toEqual([
				{ id: "d1", version: "v1" },
				{ id: "d2", version: "v1" },
			]);
			expect(await f.journalRows()).toEqual([]);
			const legacyKey = crypto.randomUUID();
			const legacy = await scoped.withManagedUpdates({
				idempotencyKey: legacyKey,
				updates: [
					await item("d2", "v1", "v2", "legacy-b"),
					await item("d1", "v1", "v2", "legacy-a"),
				],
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
				updates: [
					await item("d1", "v1", "v2", "legacy-a"),
					await item("d2", "v1", "v2", "legacy-b"),
				],
			});
			expect(legacyReplay).toMatchObject({
				status: "replayed",
				receipt: { receiptId: legacy.receipt.receiptId },
			});
			expect(canonicalValueJson(legacyReplay.receipt.metadata)).toBe(
				canonicalValueJson(legacy.receipt.metadata),
			);
			await f.q(
				`UPDATE ${f.controlTables.admission} SET protected_batch_receipt_floor = 3 WHERE tenant_id = $1`,
				[f.tenant],
			);
			const key = crypto.randomUUID();
			const committed = await scoped.withManagedUpdates({
				idempotencyKey: key,
				updates: [await item("d2", "v2", "v3", "batch-b"), await item("d1", "v2", "v3", "batch-a")],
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
				updates: metadata.targets.map((target) => ({ resource: target.resource, version: "v3" })),
			});
			for (const target of metadata.targets)
				expect(target.hierarchy.links[0]).toMatchObject(target.resource);
			const replayed = await scoped.withManagedUpdates({
				idempotencyKey: key,
				updates: [await item("d1", "v2", "v3", "batch-a"), await item("d2", "v2", "v3", "batch-b")],
			});
			expect(replayed.status).toBe("replayed");
			expect(canonicalValueJson(replayed.receipt.metadata)).toBe(canonicalValueJson(metadata));
			await expect(
				scoped.withManagedUpdates({
					idempotencyKey: key,
					updates: [
						await item("d1", "v2", "v3", "changed"),
						await item("d2", "v2", "v3", "batch-b"),
					],
				}),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
			const ordered = await scoped.withManagedUpdates({
				idempotencyKey: crypto.randomUUID(),
				updates: [await item(tilde, "v1", "v2", "tilde"), await item(emoji, "v1", "v2", "emoji")],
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
				updates: [await item("d1", "v3", "v4", "one")],
			});
			expect(single.receipt.metadata.schemaVersion).toBe(2);
			const receipts = createPostgresProtectedWriteReceipts({
				receiptRoute: f.authority.receiptRoute(),
			});
			expect(await receipts.forScope(f.scope).lookup({ idempotencyKey: legacyKey })).toEqual(
				legacy.receipt,
			);
			const raw = (
				await f.q("SELECT metadata FROM c2p_receipt_v1 WHERE idempotency_key = $1", [key])
			)[0]?.metadata;
			const stored = (typeof raw === "string" ? JSON.parse(raw) : raw) as {
				evaluatedAt: string;
				consistency: { mode?: string; authorityReadAt?: string };
				targets: { hierarchy: { validUntil: string | null } }[];
			};
			stored.evaluatedAt = "2020-01-01T00:00:00.000Z";
			if (stored.consistency.mode === "boundedStale")
				stored.consistency.authorityReadAt = stored.evaluatedAt;
			for (const target of stored.targets) target.hierarchy.validUntil = "2020-01-02T00:00:00.000Z";
			const published = await c2Publish(f.store, c2Policy2);
			const active = (
				await f.q(
					"SELECT generation::text AS generation, digest FROM rolebook_policy_active WHERE singleton",
				)
			)[0] as { generation: number | string; digest: string } | undefined;
			expect(active).toBeDefined();
			expect(published).toBeDefined();
			await f.q(
				`UPDATE ${f.controlTables.admission} SET policy_generation = $1::bigint, policy_active_digest = $2 WHERE tenant_id = $3`,
				[active?.generation, active?.digest, f.tenant],
			);
			await f.q("UPDATE c2p_receipt_v1 SET metadata = $1::text::jsonb WHERE idempotency_key = $2", [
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
			await f.q("UPDATE c2p_receipt_v1 SET metadata = $1::text::jsonb WHERE idempotency_key = $2", [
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
		const f = await c2EnrolledFixture();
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
				let wrote = false;
				f.armResultSeam({
					once: true,
					observe: (sql) => {
						if (sql.includes("UPDATE") && sql.includes(`"${f.schema}"."document"`)) wrote = true;
					},
					// After target DML, only the final admission fence is FOR SHARE. An earlier
					// unlocked admission read must not consume this seam.
					match: (sql) =>
						wrote && sql.includes("protected_batch_receipt_floor") && sql.includes("FOR SHARE"),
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
				f.disarmResultSeam();
			}
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
			expect(await f.q("SELECT event_id FROM c2p_outbox_v1")).toEqual([]);
		} finally {
			f.disarmResultSeam();
			await f.close();
		}
	}, 60_000);

	test("C2 32-target enrolled batch records metadata version 3", async () => {
		const f = await c2EnrolledFixture();
		try {
			await f.q(
				`UPDATE ${f.controlTables.admission} SET protected_batch_receipt_floor = 3 WHERE tenant_id = $1`,
				[f.tenant],
			);
			const ids = Array.from({ length: 32 }, (_, index) => `b${String(index).padStart(2, "0")}`);
			for (const id of ids) await f.create("document", id, c2Ref("folder", "f1"));
			const incarnation = async (id: string) =>
				String(
					(
						await f.q(
							`SELECT incarnation_id FROM ${f.documentTables.owner} WHERE tenant_id = $1 AND resource_id = $2`,
							[f.tenant, id],
						)
					)[0]?.incarnation_id,
				);
			// This full-size batch checks receipt shape. The lifetime tests use their own short budgets.
			const authority = f.makeAuthority({ maxLifetimeMs: 30_000 });
			const committed = await authority.forScope(f.scope).withManagedUpdates({
				idempotencyKey: crypto.randomUUID(),
				updates: await Promise.all(
					ids.map(async (id) => ({
						resource: c2Ref("document", id),
						action: "update",
						incarnationId: await incarnation(id),
						postVersion: "v2",
						expectedVersion: "v1",
						patch: { title: id },
					})),
				),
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
			expect((await f.q("SELECT event_id FROM c2p_outbox_v1")).length).toBeGreaterThan(0);
		} finally {
			await f.close();
		}
	}, 180_000);

	test("F5 admission/gate refusals: building, readmit, protocol floor, admission epoch, policy/runtime incompatibility, missing and wrong bootstrap, and a first-party re-resolve mismatch are typed with no callback, effect or J disclosure", async () => {
		const f = await c2EnrolledFixture();
		try {
			const stored = await f.intent();
			await f.authority.forScope(f.scope).withAuthorizedTransaction(stored, f.update);
			await f.q(
				`UPDATE "${f.schema}".document SET version = 'v1', title = 'before' WHERE workspace_id = $1 AND id = 'd1'`,
				[f.tenant],
			);
			let called = false;
			const callback = async () => {
				called = true;
				return { version: "v2" };
			};
			const admission = f.controlTables.admission;
			const isIdentityRead = (sql: string) =>
				sql.includes("identity_projection") &&
				sql.includes("revision::text AS revision") &&
				sql.includes("AS expiry");
			const identityStages: { stage: string; revision: unknown; mutated: boolean }[] = [];
			const cases: readonly {
				readonly name: string;
				readonly apply: () => Promise<unknown>;
				readonly restore: () => Promise<unknown>;
				readonly reason?: string;
				readonly lookup?: boolean;
				readonly verify?: () => Promise<void>;
			}[] = [
				{
					name: "building",
					apply: () =>
						f.q(`UPDATE ${admission} SET state = 'building' WHERE tenant_id = $1`, [f.tenant]),
					restore: () =>
						f.q(`UPDATE ${admission} SET state = 'active' WHERE tenant_id = $1`, [f.tenant]),
					reason: "building",
				},
				{
					name: "readmit (a new building lifecycle)",
					apply: () =>
						f.q(
							`UPDATE ${admission} SET state = 'building', lifecycle_generation = lifecycle_generation + 1 WHERE tenant_id = $1`,
							[f.tenant],
						),
					restore: () =>
						f.q(
							`UPDATE ${admission} SET state = 'active', lifecycle_generation = lifecycle_generation - 1 WHERE tenant_id = $1`,
							[f.tenant],
						),
					reason: "building",
				},
				{
					name: "protocol floor",
					apply: () =>
						f.q(`UPDATE ${admission} SET protocol_floor = 99 WHERE tenant_id = $1`, [f.tenant]),
					restore: () =>
						f.q(`UPDATE ${admission} SET protocol_floor = 1 WHERE tenant_id = $1`, [f.tenant]),
					reason: "protocol_floor",
				},
				{
					name: "admission epoch changed",
					apply: () =>
						f.q(`UPDATE ${admission} SET authority_epoch = 'epoch-x' WHERE tenant_id = $1`, [
							f.tenant,
						]),
					restore: () =>
						f.q(`UPDATE ${admission} SET authority_epoch = $2 WHERE tenant_id = $1`, [
							f.tenant,
							C2_EPOCH,
						]),
					reason: "epoch_mismatch",
				},
				{
					name: "missing bootstrap",
					apply: () =>
						f.q(
							`UPDATE "${f.schema}".tenant_admin SET id = 'admin-moved' WHERE workspace_id = $1`,
							[f.tenant],
						),
					restore: () =>
						f.q(`UPDATE "${f.schema}".tenant_admin SET id = 'admin' WHERE workspace_id = $1`, [
							f.tenant,
						]),
				},
				{
					name: "wrong bootstrap incarnation",
					apply: () =>
						f.q(`UPDATE "${f.schema}".tenant_admin SET incarnation = '2' WHERE workspace_id = $1`, [
							f.tenant,
						]),
					restore: () =>
						f.q(`UPDATE "${f.schema}".tenant_admin SET incarnation = '1' WHERE workspace_id = $1`, [
							f.tenant,
						]),
				},
				{
					/**
					 * r4: ONLY the final re-resolve result is altered. Every post-clock read of the first-party
					 * projection row is traced in order with its UNMODIFIED revision: the initial resolve
					 * (no lock), the issuer's eligibility fence and fact fence (`FOR SHARE`), then the final
					 * re-resolve (no lock) — the only result mutated. The final read is reached only after the
					 * initial resolve and both fences passed, so the refusal is the re-resolve comparison's.
					 */
					name: "first-party re-resolve mismatch",
					apply: async () => {
						identityStages.length = 0;
						f.armResultSeam({
							once: false,
							observe: (sql, rows) => {
								if (isIdentityRead(sql))
									identityStages.push({
										stage: sql.includes("FOR SHARE") ? "fence" : "resolve",
										revision: rows[0]?.revision,
										mutated: false,
									});
							},
							match: (sql) =>
								isIdentityRead(sql) &&
								!sql.includes("FOR SHARE") &&
								identityStages.map((entry) => entry.stage).join(",") ===
									"resolve,fence,fence,resolve",
							mutate: (row) => {
								const final = identityStages.at(-1);
								if (final) final.mutated = true;
								row.revision = "999999";
							},
						});
					},
					restore: async () => f.disarmResultSeam(),
					reason: "identity_unavailable",
					lookup: false,
					verify: async () => {
						const [current] = (await f.q(
							`SELECT revision::text AS revision FROM "${f.schema}".identity_projection WHERE tenant_id = $1 AND id = $2`,
							[f.tenant, f.scope.actor.id],
						)) as unknown as { revision: string }[];
						expect(current?.revision).toBeDefined();
						expect(current?.revision).not.toBe("999999");
						// initial resolve → issuer eligibility fence → issuer fact fence → final re-resolve; no
						// identity read after the refused comparison (no seal fence).
						expect(identityStages).toEqual([
							{ stage: "resolve", revision: current?.revision, mutated: false },
							{ stage: "fence", revision: current?.revision, mutated: false },
							{ stage: "fence", revision: current?.revision, mutated: false },
							{ stage: "resolve", revision: current?.revision, mutated: true },
						]);
						expect(f.resultSeamFired()).toBe(1);
						expect(called).toBe(false);
						expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
						expect((await f.journalRows()).length).toBe(1);
					},
				},
			];
			for (const testCase of cases) {
				await testCase.apply();
				const at = f.mark();
				const write = await c2Refusal(
					f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
				);
				expect({ name: testCase.name, code: (write as { code?: unknown }).code }).toEqual({
					name: testCase.name,
					code: "HIERARCHY_UNAVAILABLE",
				});
				if (testCase.reason)
					expect({ name: testCase.name, reason: (write as { reason?: unknown }).reason }).toEqual({
						name: testCase.name,
						reason: testCase.reason,
					});
				if (testCase.lookup !== false)
					await expect(f.authority.forScope(f.scope).lookupReceipt(stored)).rejects.toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
					});
				expect({ name: testCase.name, lookup: f.since(at).some(f.isLookup) }).toEqual({
					name: testCase.name,
					lookup: testCase.lookup === false,
				});
				await testCase.verify?.();
				await testCase.restore();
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
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect((await f.journalRows()).length).toBe(1);
		} finally {
			f.disarmResultSeam();
			await f.close();
		}
	}, 25_000);

	test("F5 H cardinality: zero and duplicate admitted H rows are typed corrupt before any J read, R, callback or effect", async () => {
		const f = await c2EnrolledFixture();
		try {
			let called = false;
			const callback = async () => {
				called = true;
				return { version: "v2" };
			};
			const hierarchy = f.controlTables.hierarchyTenant;
			// TEST-OWNED schema DDL: release H from its key and its referencing foreign keys.
			const constraints = (await f.q(
				`SELECT conname, contype::text AS contype, conrelid::regclass::text AS relation FROM pg_constraint WHERE (confrelid = $1::regclass AND contype = 'f') OR (conrelid = $1::regclass AND contype = 'p')`,
				[hierarchy],
			)) as { conname: string; contype: string; relation: string }[];
			// r9: ordered by `contype`, never by relation spelling — every selected foreign key ('f')
			// first, then H's own primary key ('p'). No CASCADE.
			for (const contype of ["f", "p"])
				for (const constraint of constraints.filter((entry) => entry.contype === contype))
					await f.q(`ALTER TABLE ${constraint.relation} DROP CONSTRAINT "${constraint.conname}"`);
			for (const count of [2, 0]) {
				if (count === 2)
					await f.q(`INSERT INTO ${hierarchy} SELECT * FROM ${hierarchy} WHERE tenant_id = $1`, [
						f.tenant,
					]);
				else await f.q(`DELETE FROM ${hierarchy} WHERE tenant_id = $1`, [f.tenant]);
				expect(
					(
						await f.q(`SELECT count(*)::int AS n FROM ${hierarchy} WHERE tenant_id = $1`, [
							f.tenant,
						])
					)[0],
				).toEqual({ n: count });
				const at = f.mark();
				await expect(
					f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), callback),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
				const write = f.since(at);
				const t0 = write.findIndex(f.isWriteStart);
				expect(write.slice(t0).some(f.isLookup)).toBe(false);
				expect(write.some(f.isTargetLock)).toBe(false);
			}
			expect(called).toBe(false);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("F5 bootstrap alias: an adapter over the profile's bootstrap relation can never be configured, so no protected target can alias the bootstrap R row", async () => {
		const f = await c2EnrolledFixture();
		try {
			const aliasAdapter = createPostgresSharingAdapter({
				executor: f.executor,
				resource: {
					resourceType: "tenant_admin",
					table: [f.schema, "tenant_admin"] as const,
					sharingTablePrefix: `c2ta_${f.schema.slice(6)}`,
					tenantColumn: "workspace_id",
					idColumn: "id",
					resourceVersionColumn: "version",
					resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
						trustedResource({ type: "tenant_admin", id: String(row.id) }, [], {}),
				},
				fencePolicy: createPostgresPolicyFence({ schema: f.schema }),
				lockEligibleSubjects: f.projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: f.projection.revalidateAuthorizationFacts,
			});
			expect(() =>
				configurePostgresAdapterHierarchyReads(aliasAdapter, {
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
	}, 25_000);

	test("F3 opening contention: a serialization failure at the write's BEGIN after a proved enrolled preliminary route is typed serialization_conflict with no callback, effect or J", async () => {
		const f = await c2EnrolledFixture();
		try {
			let called = false;
			const order = f.beforeWrite(async () => {
				throw Object.assign(new Error("could not serialize access"), { code: "40001" });
			});
			await expect(
				f.authority.forScope(f.scope).withAuthorizedTransaction(await f.intent(), async () => {
					called = true;
					return { version: "v2" };
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "serialization_conflict" });
			expect(order.slice(0, 3)).toEqual([
				"preliminary-probe",
				"preliminary-commit",
				"write-begin-held",
			]);
			expect(called).toBe(false);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("F3 opening contention: a serialization failure at an enrolled batch's BEGIN is serialization_conflict with no effect or J", async () => {
		const f = await c2EnrolledFixture();
		try {
			const order = f.beforeWrite(async () => {
				throw Object.assign(new Error("could not serialize access"), { code: "40001" });
			});
			const {
				payload: _payload,
				idempotencyKey: _key,
				postVersion: _post,
				...base
			} = await f.intent();
			await expect(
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
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "serialization_conflict" });
			expect(order.slice(0, 3)).toEqual([
				"preliminary-probe",
				"preliminary-commit",
				"write-begin-held",
			]);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	test("F1 preliminary contention: a retryable serialization failure of the preliminary route probe is retried as the read-only probe; the callback runs once, after the route is re-established", async () => {
		const f = await c2EnrolledFixture();
		try {
			let probes = 0;
			let calls = 0;
			let callbackAfterProbes = -1;
			// r13: the trace position (absolute) at callback entry.
			let callbackEntry = -1;
			f.trace.hook = async (text) => {
				if (f.isRouteProbe(text.trim()) && ++probes === 1)
					throw Object.assign(new Error("could not serialize access"), { code: "40001" });
			};
			const at = f.mark();
			const result = await f.portlessAuthority
				.forScope(f.flatScope)
				.withAuthorizedTransaction(await f.intent({}, f.flatTenant), async (guard) => {
					calls += 1;
					callbackAfterProbes = probes;
					callbackEntry = f.trace.statements.length;
					await guard.executor.query(
						`UPDATE "${f.schema}".document SET version = 'v2' WHERE workspace_id = $1 AND id = 'd1'`,
						[f.flatTenant],
					);
					return { version: "v2" };
				});
			f.trace.hook = undefined;
			expect(result.status).toBe("committed");
			expect(result.receipt.metadata.schemaVersion).toBe(1);
			expect(calls).toBe(1);
			// r13 phase/order evidence, relative to the first write start and the callback entry.
			const statements = f.since(at);
			const write = statements.findIndex(f.isWriteStart);
			const callback = callbackEntry - at;
			expect(write).toBeGreaterThan(-1);
			expect(callback).toBeGreaterThan(write);
			const probeIndices = statements.flatMap((sql, index) => (f.isRouteProbe(sql) ? [index] : []));
			// Before the write: the injected preliminary failure (traced, never executed), then the
			// read-only preliminary retry; no lookup.
			expect(probeIndices.filter((index) => index < write).length).toBe(2);
			expect(statements.slice(0, write).some(f.isLookup)).toBe(false);
			// After the write start and before the sole callback: the write's own route probe, then the
			// authorization decision read's current-route check.
			expect(probeIndices.filter((index) => index > write && index < callback).length).toBe(2);
			// The callback entered after exactly those four probes.
			expect(probeIndices.filter((index) => index < callback).length).toBe(4);
			expect(callbackAfterProbes).toBe(4);
		} finally {
			f.trace.hook = undefined;
			await f.close();
		}
	}, 25_000);

	test("F5 route transition: a tenant whose enrollment starts between the flat preliminary read and the write is refused in-write before any J read, R, callback or effect", async () => {
		const f = await c2EnrolledFixture();
		try {
			let called = false;
			const scoped = f.authority.forScope(f.flatScope);
			const order = f.beforeWrite(async () => {
				await f.q(
					`INSERT INTO ${f.controlTables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES ($1, 1, 1)`,
					[f.flatTenant],
				);
			});
			const at = f.mark();
			const error = await c2Refusal(
				scoped.withAuthorizedTransaction(await f.intent({}, f.flatTenant), async () => {
					called = true;
					return { version: "v2" };
				}),
			);
			expect(order).toEqual([
				"preliminary-probe",
				"preliminary-commit",
				"write-begin-held",
				"write-begin-released",
			]);
			expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
			const statements = f.since(at);
			const write = statements.findIndex(f.isWriteStart);
			expect(statements.slice(write).some(f.isLookup)).toBe(false);
			expect(statements.some(f.isTargetLock)).toBe(false);
			expect(called).toBe(false);
			expect(await f.journalRows(f.flatTenant)).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	/**
	 * r15: the bound first-party protocol-1 issuer itself rejects with ConsistencyUnavailableError
	 * (its projection row for the actor is not well-formed: `assignments` is not an array) during an
	 * ACTIVE ENROLLED protected write. `resolvePostgresProtectedIdentity` classifies that rejection
	 * as typed `identity_unavailable` — before the issuer fence, the callback, any effect or a J write.
	 */
	test("C2 bound issuer consistency: an active enrolled write whose bound first-party issuer rejects with ConsistencyUnavailableError is typed identity_unavailable before the issuer fence, callback, effect or J write", async () => {
		const f = await c2EnrolledFixture();
		try {
			await f.q(
				`UPDATE "${f.schema}".identity_projection SET assignments = '{}'::jsonb, revision = revision + 1 WHERE tenant_id = $1 AND subject_type = 'user' AND id = 'alice'`,
				[f.tenant],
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
			const write = statements.findIndex(f.isWriteStart);
			expect(write).toBeGreaterThan(-1);
			const identityReads = statements
				.slice(write)
				.filter((sql) => sql.includes("identity_projection") && sql.includes("AS expiry"));
			// Exactly the bound issuer's unlocked resolve at the captured instant; never its fence.
			expect(identityReads.length).toBe(1);
			expect(identityReads.some((sql) => sql.includes("FOR SHARE"))).toBe(false);
			// The generic resolver and the generic fences are never consulted on the enrolled route.
			expect(f.genericCalls()).toBe(0);
			expect(f.genericFenceCalls()).toBe(0);
			expect(called).toBe(false);
			expect(await f.document()).toEqual([{ version: "v1", title: "before" }]);
			expect(await f.journalRows()).toEqual([]);
		} finally {
			await f.close();
		}
	}, 25_000);

	/**
	 * r10 on an ENROLLED tenant (t1, active, `document` non-inheriting): delete runs the routed
	 * preliminary read — probe, CURRENT gate — and refuses `enrolled` there, before J, a write
	 * transaction, or a target lock. Batch is an enrolled update: it passes that gate and commits
	 * one schema-2 receipt.
	 */
	test("R10 enrolled route: delete refuses `enrolled` after the current gate and before J or R; batch commits schema 2", async () => {
		const f = await c2EnrolledFixture();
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
			expect(statements.filter((sql) => sql.startsWith("BEGIN")).length).toBe(1);
			const probe = statements.findIndex(f.isRouteProbe);
			expect(probe).toBeGreaterThan(-1);
			expect(statements.slice(probe + 1).some((sql) => sql.includes("_hierarchy_admission"))).toBe(
				true,
			);
			expect(statements.some(f.isWriteStart)).toBe(false);
			expect(statements.some(f.isLookup)).toBe(false);
			expect(statements.some(f.isTargetLock)).toBe(false);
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
			expect(await f.document()).toEqual([{ version: "v2", title: "batch" }]);
			expect(await f.journalRows()).toHaveLength(1);
		} finally {
			await f.close();
		}
	}, 25_000);

	/**
	 * r10 held route transitions (independent cases, each on a fresh fixture). Between the flat
	 * preliminary read's COMMIT (a legacy c2p lookup) and the protected write's BEGIN, the flat
	 * tenant becomes an ACTIVE, ADMITTED tenant through the real C1 lifecycle (enroll → inventory →
	 * activate; public enrollment marks the barrier), then the case's test-owned admission state
	 * applies. The write's own probe routes enrolled and the CURRENT gate decides before the terminal
	 * held `enrolled` for delete (inheriting and non-inheriting); a changed admission epoch →
	 * `epoch_mismatch`; `document` removed from the enrolled
	 * types → `not_enrolled`; a retryable serialization failure INSIDE the in-write current gate
	 * (after the write's probe observed enrolled) → `serialization_conflict`. Never a c2p J read,
	 * target lock or effect after the write starts.
	 */
	const heldTransitions: readonly {
		readonly name: string;
		readonly kind: "delete" | "batch";
		readonly state: "inheriting" | "nonInheriting" | "epoch" | "notEnrolled" | "contention";
		readonly expected: Record<string, unknown>;
	}[] = [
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
	];
	for (const transition of heldTransitions)
		test(`F5 route transition (${transition.name}): a flat tenant activated between the flat preliminary read and the write is decided by the in-write current gate before any c2p J read, target lock or effect`, async () => {
			const f = await c2EnrolledFixture();
			const { kind, state } = transition;
			let injected = 0;
			try {
				const scoped = f.authority.forScope(f.flatScope);
				const { payload: _payload, postVersion: _post, ...base } = await f.intent({}, f.flatTenant);
				const flatControl = f.control.forTenant({
					tenantId: f.flatTenant,
					actor: c2User("alice"),
				});
				const admission = f.controlTables.admission;
				let writeBegin = -1;
				const order = f.beforeWrite(async () => {
					// The hook runs right after the write's BEGIN was recorded and before it is sent.
					writeBegin = f.trace.statements.length - 1;
					// r9: t2's operator (the SAME self-scoped `tenant_operator` on `tenant_admin/admin` as
					// t1) is installed only now, after the flat preliminary read, before public enrollment.
					await f.setIdentity(f.flatTenant, "alice", [
						["tenant_operator", "tenant_admin", "admin"],
					]);
					for (const [table, id] of [
						[f.workspaceTables.owner, "w1"],
						[f.folderTables.owner, "f1"],
					] as const) {
						await f.q(
							`INSERT INTO ${table}(tenant_id,resource_id,subject_type,subject_id,created_at,created_by_type,created_by_id) VALUES ($1,$2,'user','alice',now(),'user','alice')`,
							[f.flatTenant, id],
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
					expect(await f.operations.runInventoryBatch(f.flatTenant)).toEqual({
						status: "complete",
					});
					expect(
						await flatControl.activate({
							idempotencyKey: `r10-${kind}-${state}-activate-${crypto.randomUUID()}`,
						}),
					).toMatchObject({ status: "activated" });
					// Test-owned admission state (as t1's `setInheriting`), applied after activation.
					if (state !== "inheriting")
						await f.q(`UPDATE ${admission} SET inheriting_types = $1 WHERE tenant_id = $2`, [
							JSON.stringify(["folder", "workspace"]),
							f.flatTenant,
						]);
					if (state === "epoch")
						await f.q(`UPDATE ${admission} SET authority_epoch = 'epoch-x' WHERE tenant_id = $1`, [
							f.flatTenant,
						]);
					if (state === "notEnrolled")
						await f.q(`UPDATE ${admission} SET enrolled_types = $1 WHERE tenant_id = $2`, [
							JSON.stringify(["folder", "workspace"]),
							f.flatTenant,
						]);
					if (state === "contention") {
						// After the WRITE's own route probe (on the write's client) observed enrolled, the
						// current gate's first admission read fails with a retryable serialization error.
						const writeClient = f.trace.statements[writeBegin]?.client;
						let probed = false;
						f.trace.hook = async (text) => {
							if (f.trace.statements.at(-1)?.client !== writeClient) return;
							const sql = text.trim();
							if (f.isRouteProbe(sql)) probed = true;
							else if (probed && sql.includes("_hierarchy_admission")) {
								injected += 1;
								throw Object.assign(new Error("could not serialize access"), { code: "40001" });
							}
						};
					}
				});
				const at = f.mark();
				const error = await c2Refusal(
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
				);
				f.trace.hook = undefined;
				expect(order).toEqual([
					"preliminary-probe",
					"preliminary-commit",
					"write-begin-held",
					"write-begin-released",
				]);
				expect(error).toMatchObject(transition.expected);
				if (state === "contention") expect(injected).toBeGreaterThan(0);
				// The transition really happened: t2 is now an active admitted tenant.
				expect(
					await f.q(`SELECT state FROM ${admission} WHERE tenant_id = $1`, [f.flatTenant]),
				).toEqual([{ state: "active" }]);
				// The flat preliminary read took its legacy c2p lookup BEFORE the write began.
				expect(writeBegin).toBeGreaterThanOrEqual(at);
				expect(
					f.trace.statements
						.slice(at, writeBegin)
						.some((entry) => f.isLookup(entry.text.trim()) && entry.text.includes("c2p_")),
				).toBe(true);
				// The protected write's own statements: from its BEGIN, on its own client (the control
				// lifecycle ran on other pool clients while that BEGIN was held).
				const begin = f.trace.statements[writeBegin];
				expect(begin?.text.trim().startsWith("BEGIN")).toBe(true);
				const write = f.trace.statements
					.slice(writeBegin)
					.filter((entry) => entry.client === begin?.client)
					.map((entry) => entry.text.trim());
				// The write's probe, then the CURRENT gate's admission read in the same transaction.
				const probe = write.findIndex(f.isRouteProbe);
				expect(probe).toBeGreaterThan(-1);
				expect(write.slice(probe + 1).some((sql) => sql.includes("_hierarchy_admission"))).toBe(
					true,
				);
				expect(write.some(f.isLookup)).toBe(false);
				expect(write.some(f.isTargetLock)).toBe(false);
				expect(
					write.some((sql) => /^(UPDATE|DELETE)\b/i.test(sql) && sql.includes('."document"')),
				).toBe(false);
				// No protected-write (`c2p`) journal lookup by ANY client after the write started; control
				// lifecycle receipts live in their own journal and are not protected-write J.
				expect(
					f.trace.statements
						.slice(writeBegin)
						.some((entry) => f.isLookup(entry.text.trim()) && entry.text.includes("c2p_")),
				).toBe(false);
				expect(await f.document(f.flatTenant)).toEqual([{ version: "v1", title: "before" }]);
				expect(await f.journalRows(f.flatTenant)).toEqual([]);
			} finally {
				f.trace.hook = undefined;
				await f.close();
			}
		}, 25_000);
});
