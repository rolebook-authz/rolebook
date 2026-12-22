import { Database } from "bun:sqlite";
import { beforeAll, afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createSharingClient } from "@rolebook/client";
import { canonicalPolicyJson, definePolicy, trustedResource } from "@rolebook/core";
import { createSharingHandler, createDelegatedDispatch } from "@rolebook/server";
import { createDelegatedAttemptSealer } from "@rolebook/sharing";
import { createDelegationGrantService } from "@rolebook/sharing";
import {
	createHmacInvitationTokens,
	createDelegationGrantModel,
	createDelegationFactRegistry,
	generateListingCursorKey,
	type RestoreEpochAuthority,
	type ResourceKey,
	createVersionedSharing,
	defineSharing,
	policyDigest,
} from "@rolebook/sharing";
import { delegatedLookupKey } from "@rolebook/sharing/internal/delegation";
import { publicWriteJournalCases } from "../../sharing/tests/public-write-journals.js";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	createSqliteSharingAdapter,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteProtectedWriteReceipts,
	createSqliteProtectedWriteOutbox,
	createSqliteProtectedWriteDeliveryWorker,
	applyAccessChangeDeliveryMigrations,
	applyResourceSharingMigrations,
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	sharingTables,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { withImmediateRetry, type ImmediateSqliteTransaction } from "../src/sql.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { portWorkerHost } from "./bun-query-support.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
describe.each(["bun", "libsql", "worker"] as const)("managed %s same-tenant moves", (driver) => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-managed-move-")),
		path = join(directory, "db.sqlite");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
	const client = createClient({ url: `file:${path}` });
	let batchStatements: string[] | undefined;
	let loseCommitAcknowledgement = false;
	/**
	 * r11 phase-aware COMMIT seam (one per driver transaction stream): per transaction, whether it
	 * recorded the receipt journal (`_receipt_v1`, the protected WRITE) or only ran the read-only
	 * route probe (`AS enrolled`, the preliminary read). The lost-acknowledgement flag is consumed
	 * ONLY by the COMMIT of a receipt-writing transaction; state resets at BEGIN, COMMIT and ROLLBACK.
	 */
	const commitPhase = () => {
		let journalWritten = false;
		let routeProbed = false;
		const reset = () => {
			journalWritten = false;
			routeProbed = false;
		};
		return {
			begin: reset,
			rollback: reset,
			statement(sql: string) {
				batchStatements?.push(sql);
				if (sql.startsWith("INSERT INTO") && sql.includes("_receipt_v1")) journalWritten = true;
				if (sql.includes("AS enrolled")) routeProbed = true;
			},
			/** Whether THIS commit's acknowledgement is to be lost. */
			commit(): boolean {
				// A preliminary read (probe, no receipt) or any other transaction never consumes it.
				const phase = journalWritten ? "write" : routeProbed ? "preliminary" : "other";
				reset();
				if (loseCommitAcknowledgement && phase === "write") {
					loseCommitAcknowledgement = false;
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
				else if (sql === "ROLLBACK") bunPhase.rollback();
				else if (sql !== "COMMIT") bunPhase.statement(sql);
				if (sql === "COMMIT" && bunPhase.commit())
					return {
						get columnNames() {
							return statement.columnNames;
						},
						all(...values) {
							return statement.all(...values);
						},
						run(...values) {
							statement.run(...values);
							throw new Error("Lost move commit acknowledgement");
						},
						finalize() {
							statement.finalize();
						},
					};
				return statement;
			},
		}),
	);
	const wrappedClient = new Proxy(client, {
		get(target, key) {
			if (key === "transaction")
				return async (...args: Parameters<typeof client.transaction>) => {
					const tx = await target.transaction(...args);
					const phase = commitPhase();
					return new Proxy(tx, {
						get(transaction, property) {
							if (property === "commit")
								return async () => {
									await transaction.commit();
									if (phase.commit()) throw new Error("Lost move commit acknowledgement");
								};
							if (property === "rollback")
								return async () => {
									phase.rollback();
									await transaction.rollback();
								};
							if (property === "execute")
								return (statement: { sql?: string } | string) => {
									const text = typeof statement === "string" ? statement : statement?.sql;
									if (typeof text === "string") phase.statement(text);
									return transaction.execute(statement as never);
								};
							const value = Reflect.get(transaction, property);
							return typeof value === "function" ? value.bind(transaction) : value;
						},
					});
				};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	// One worker on a real thread, losing a receipt-writing COMMIT answer on request; the request
	// stream is observed BEFORE the port host decides on a COMMIT's acknowledgement.
	const workerPhase = commitPhase();
	const workerBase = portWorkerHost(() => workerPhase.commit());
	const workerExecutor = createBunSqliteQueryExecutorWithHost(
		{ filename: path, maxConnections: 1 },
		(filename, events) => {
			const handle = workerBase(filename, events);
			return {
				...handle,
				post: (message) => {
					let request: { op?: string; sql?: string } = {};
					try {
						request = JSON.parse(String(message)) as typeof request;
					} catch {
						request = {};
					}
					if (request.op === "begin") workerPhase.begin();
					else if (request.op === "rollback") workerPhase.rollback();
					else if (request.op === "tx-query" && typeof request.sql === "string")
						workerPhase.statement(request.sql);
					handle.post(message);
				},
			};
		},
	);
	const executor =
		driver === "bun"
			? bunExecutor
			: driver === "worker"
				? workerExecutor
				: createLibsqlExecutor(() => wrappedClient);

	const actor = { type: "user", id: "actor" } as const,
		owner = { type: "user", id: "owner" } as const;
	const scope = { tenantId: "tenant", actor };
	let lieAncestry = false;
	let dispatchFence: unknown;
	let anchorWaitUntil = 0;
	let fenceHook: ((tx: ParameterizedSqliteExecutor) => Promise<void>) | undefined;
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const descriptor = {
		delegation: { tablePrefix: "delegated" },
		resourceType: "document",
		table: "document",
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "document", id: String(row.id) },
				[{ type: "folder", id: lieAncestry ? "forged-parent" : String(row.parent_id) }],
				{ title: row.title, parentId: row.parent_id },
			),
	};
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: (input) =>
			dispatchFence === undefined
				? projection.lockEligibleSubjects(input)
				: Promise.resolve(dispatchFence as boolean),
		async revalidateAuthorizationFacts(input) {
			await fenceHook?.(input.executor);
			return projection.revalidateAuthorizationFacts(input);
		},
	});
	const tables = sharingTables(descriptor),
		store = createSqlitePolicyStore({ executor });
	const managed = {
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
		fields: [{ field: "title", column: "title", codec: "text" as const }],
	};
	const managedMove = {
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
				{ field: "label", column: "label", codec: "text" as const, nullable: true },
				{ field: "enabled", column: "enabled", codec: "boolean" as const },
				{ field: "quota", column: "quota", codec: "safe-integer" as const },
			],
		},
		sourceAction: "remove",
		destinationAction: "accept",
	};
	const policy = definePolicy({
		version: "managed-move-v1",
		resources: {
			folder: { actions: ["remove", "accept"] },
			document: { parent: "folder", actions: ["move", "inspect"] },
		},
		roles: {
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:move" }] },
			member: {
				scope: "document",
				rules: [
					{ effect: "allow", permission: "document:move" },
					{
						effect: "allow",
						permission: "document:inspect",
						where: { fact: "context.tenant", operator: "equals", value: "tenant" },
					},
				],
			},
			field_member: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:move", fields: ["title"] }],
			},
			parent_admin: {
				scope: "folder",
				rules: [
					{
						effect: "allow",
						permission: "folder:remove",
						where: { fact: "resource.enabled", operator: "equals", value: true },
					},
					{
						effect: "allow",
						permission: "folder:accept",
						where: { fact: "resource.enabled", operator: "equals", value: true },
					},
				],
			},
			parent_label: {
				scope: "folder",
				rules: [
					{
						effect: "allow",
						permission: "folder:remove",
						where: { fact: "resource.label", operator: "equals", value: "admin" },
					},
					{
						effect: "allow",
						permission: "folder:accept",
						where: { fact: "resource.label", operator: "equals", value: "admin" },
					},
				],
			},
			label_member: {
				scope: "document",
				rules: [
					{
						effect: "allow",
						permission: "document:move",
						where: { fact: "resource.title", operator: "equals", value: "before" },
					},
				],
			},
			parent_field: {
				scope: "folder",
				rules: [
					{ effect: "allow", permission: "folder:remove", fields: ["label"] },
					{ effect: "allow", permission: "folder:accept", fields: ["label"] },
				],
			},
			ancestor_blocked: {
				scope: "folder",
				rules: [{ effect: "deny", permission: "document:inspect" }],
			},
			parent_blocked: { scope: "folder", rules: [{ effect: "deny", permission: "folder:accept" }] },
			post_blocked: {
				scope: "document",
				rules: [
					{
						effect: "deny",
						permission: "document:move",
						where: {
							fact: "resource.parentId",
							operator: "equals",
							value: { fact: "subject.blockedParent" },
						},
					},
				],
			},
		},
	});
	const profiles = [
		"protected.update",
		"managed.update",
		"managed.updates",
		"managed.delete",
		"managed.move",
	] as const;
	const service = createDelegationGrantService({
		model: createDelegationGrantModel({
			delegableOperations: (["check", ...profiles] as const).flatMap((profile) =>
				(profile === "managed.move"
					? ["document:move", "folder:remove", "folder:accept"]
					: profile === "check"
						? ["document:inspect"]
						: ["document:move"]
				).map((permission) => ({ profile, permission })),
			),
		}),
		registry: createDelegationFactRegistry({
			version: "v1",
			entries: [
				{ prefix: "subject.blockedParent", class: "identity" },
				{ prefix: "context.tenant", class: "durableContext", loader: "tenant" },
			],
		}),
		receivingAudience: "writes",
	});
	let epochSequence = "1";
	const source: RestoreEpochAuthority = {
		async admitLease({ authority }) {
			return {
				authority,
				epochSequence,
				generation: "1",
				restoreEpoch: "epoch",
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
	const resolveAnchor = async (
		tx: ImmediateSqliteTransaction,
		tenantId: string,
		ref: ResourceKey,
	) => {
		if (anchorWaitUntil > Date.now() && ref.type === "document")
			await Bun.sleep(anchorWaitUntil - Date.now());
		const table = ref.type === "folder" ? "folder" : tables.owner;
		const column = ref.type === "folder" ? "incarnation" : "incarnation_id";
		const id = ref.type === "folder" ? "id" : "resource_id";
		const row = (
			await tx.query(`SELECT ${column} AS inc FROM ${table} WHERE tenant_id=? AND ${id}=?`, [
				tenantId,
				ref.id,
			])
		).rows[0];
		return typeof row?.inc === "string" ? { incarnationId: row.inc } : undefined;
	};
	const delegatedWriteAuthority = {
		service,
		resolveAnchor,
		async loadDurableContext(
			tx: ImmediateSqliteTransaction,
			scope: import("@rolebook/sharing").TenantContext,
			loaders: readonly string[],
		) {
			expect(loaders).toEqual(["tenant"]);
			const row = (
				await tx.query("SELECT tenant_id FROM tenant_context WHERE tenant_id=?", [scope.tenantId])
			).rows[0];
			return { tenant: row?.tenant_id };
		},
	};
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createSqliteProtectedWriteAdapter>;
	beforeAll(async () => {
		await executor.query("PRAGMA foreign_keys=ON");
		await executor.query("PRAGMA synchronous=FULL");
		await executor.query("PRAGMA busy_timeout=0");
		await executor.query(
			`CREATE TABLE main.folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,label TEXT,enabled INTEGER NOT NULL,quota INTEGER NOT NULL,expires_at INTEGER,PRIMARY KEY(tenant_id,id))`,
		);
		await executor.query(
			`CREATE TABLE main.document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL,title TEXT NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,parent_id) REFERENCES folder(tenant_id,id))`,
		);
		await executor.query("CREATE TABLE tenant_context(tenant_id TEXT PRIMARY KEY)");
		await executor.query("INSERT INTO tenant_context VALUES ('tenant')");
		await executor.query(
			`CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible INTEGER NOT NULL,revision INTEGER NOT NULL,assignments TEXT NOT NULL,groups TEXT NOT NULL,attributes TEXT NOT NULL,expires_at INTEGER,PRIMARY KEY(tenant_id,subject_type,id))`,
		);
		await executor.query(
			`INSERT INTO identity_projection VALUES ('tenant','user','actor',1,1,'[]','[]','{}',NULL),('tenant','user','owner',1,1,'[]','[]','{}',NULL)`,
		);
		await applyResourceSharingMigrations(executor, descriptor);
		await applyPolicyStoreMigrations(executor);
		await applyProtectedWriteMigrations(executor, { tablePrefix: "move" });
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: {
							member: "member",
							field_member: "field_member",
							label_member: "label_member",
						},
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
		authority = createSqliteProtectedWriteAdapter({
			delegatedAttempts,
			delegatedWriteAuthority,
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "move",
			authorityEpoch: "epoch",
			journalPrefix: "move",
			managed,
			managedMove,
		});
	}, 120000);
	afterAll(async () => {
		await workerExecutor.close();
		client.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}, 120000);
	const makeAuthority = (
		overrides: Partial<Parameters<typeof createSqliteProtectedWriteAdapter>[0]> = {},
	) =>
		createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "move",
			authorityEpoch: "epoch",
			journalPrefix: "move",
			managed,
			managedMove,
			...overrides,
		});
	async function fixture(
		options: {
			source?: boolean;
			destination?: boolean;
			memberRole?: string;
			postDeny?: boolean;
		} = {},
	) {
		const id = crypto.randomUUID(),
			source = crypto.randomUUID(),
			destination = crypto.randomUUID(),
			sourceInc = crypto.randomUUID(),
			destInc = crypto.randomUUID();
		for (const [parent, inc] of [
			[source, sourceInc],
			[destination, destInc],
		])
			await executor.query(
				`INSERT INTO main.folder(tenant_id,id,version,incarnation,label,enabled,quota,expires_at) VALUES ('tenant',?,'1',?,'folder',1,1,NULL)`,
				[parent ?? "", inc ?? ""],
			);
		await executor.query(
			`INSERT INTO main.document(tenant_id,id,version,parent_id,title) VALUES ('tenant',?,'1',?,'before')`,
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
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'user','actor',?,0,'user','owner')`,
			[id, options.memberRole ?? "member"],
		);
		const assignments = [];
		if (options.source !== false)
			assignments.push({
				subject: actor,
				role: "parent_admin",
				scope: { resource: { type: "folder", id: source }, appliesTo: "self" },
			});
		if (options.destination !== false)
			assignments.push({
				subject: actor,
				role: "parent_admin",
				scope: { resource: { type: "folder", id: destination }, appliesTo: "self" },
			});
		if (options.postDeny)
			assignments.push({
				subject: actor,
				role: "post_blocked",
				scope: { resource: { type: "document", id }, appliesTo: "self" },
			});
		await executor.query(
			`UPDATE identity_projection SET eligible=1,revision=revision+1,groups='[]',assignments=?,attributes=?,expires_at=NULL WHERE id='actor'`,
			[JSON.stringify(assignments), JSON.stringify({ blockedParent: destination })],
		);
		const incarnationId = String(
			(await executor.query(`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`, [id]))
				.rows[0]?.incarnation_id,
		);
		return {
			resource: { type: "document", id },
			action: "move",
			incarnationId,
			idempotencyKey: crypto.randomUUID(),
			expectedVersion: "1",
			postVersion: "2",
			sourceParent: { id: source, incarnationId: sourceInc, version: "1" },
			destinationParent: { id: destination, incarnationId: destInc, version: "1" },
		};
	}
	async function delegatedGrant(
		input: Awaited<ReturnType<typeof fixture>>,
		profile: (typeof profiles)[number],
		fields: readonly string[] = ["title"],
		lifetimeMs = 60000,
	) {
		return withImmediateRetry(executor, async (tx) => {
			const store = adapter.delegation;
			if (!store) throw new Error("Missing delegation store");
			const session = await store.grantSession(tx);
			const now = await session.sealInstant();
			const issued = await service.issueRoot({
				session,
				policy,
				trustedActor: actor,
				tenantId: scope.tenantId,
				dispatch: { mode: "direct" },
				eligible: async () => true,
				resolveAnchor: (ref) => resolveAnchor(tx, scope.tenantId, ref),
				request: {
					delegate: owner,
					audience: "writes",
					maxOnwardHops: 1,
					bounds: {
						operations: (profile === "managed.move"
							? ["document:move", "folder:remove", "folder:accept"]
							: ["document:move"]
						).map((permission) => ({
							profile,
							permission,
							fields: { resourceWide: true, exact: fields },
						})),
						modes: ["write"],
						anchors: [
							{ resource: input.resource, incarnationId: input.incarnationId, appliesTo: "self" },
							...[input.sourceParent, input.destinationParent].map((parent) => ({
								resource: { id: parent.id, type: "folder" },
								incarnationId: parent.incarnationId,
								appliesTo: "descendants",
							})),
						],
						notBefore: now - 1,
						expiresAt: now + lifetimeMs,
					},
				},
			});
			if (!issued.ok) throw new Error(`Grant refused: ${issued.reason}`);
			return {
				mode: "delegated" as const,
				actor: owner,
				representedSubject: actor,
				grantId: issued.grant.id,
				audience: "writes",
			};
		});
	}
	function http(actorId: string, errors?: unknown[]) {
		const handler = createSharingHandler({
			sharing,
			getContext: () => ({ tenantId: scope.tenantId, actor: { type: "user", id: actorId } }),
			delegatedDispatch: createDelegatedDispatch(authority.delegatedDispatchOptions()),
			...(errors && { onInternalError: (error: unknown) => errors.push(error) }),
		});
		return createSharingClient({
			baseUrl: "http://rolebook.test",
			fetch: (url, init) => handler(new Request(url, init)),
		}).delegated;
	}
	test("HTTP grants use transaction-bound ancestor and party facts", async () => {
		const input = await fixture();
		const errors: unknown[] = [];
		const issuer = http(actor.id, errors),
			delegate = http(owner.id, errors);
		const bounds = {
			operations: [
				{ profile: "check", permission: "document:inspect", fields: { resourceWide: true } },
			],
			modes: ["check"],
			anchors: [
				{
					resource: { type: "folder", id: input.sourceParent.id },
					incarnationId: input.sourceParent.incarnationId,
					appliesTo: "descendants",
				},
			],
			notBefore: 0,
			expiresAt: Date.now() + 60000,
		} as const;
		const request = {
			delegate: owner,
			audience: "writes",
			bounds,
			maxOnwardHops: 1,
			idempotencyKey: crypto.randomUUID(),
		};
		const root = await issuer.issueRoot(request);
		if (!root.ok) throw Error(root.code);
		expect(root.code).toBe("APPLIED");
		expect(await issuer.issueRoot(request)).toMatchObject({
			code: "ALREADY_APPLIED",
			grantId: root.grantId,
		});
		expect(await issuer.issueRoot({ ...request, maxOnwardHops: 0 })).toMatchObject({
			code: "CONFLICT",
		});
		const grantRows = async () =>
			(
				await executor.query(
					`SELECT (SELECT COUNT(*) FROM delegated_delegation_grant_v1) AS grants,
						(SELECT COUNT(*) FROM delegated_delegation_write_idempotency_v1) AS receipts`,
				)
			).rows[0];
		const issuedRows = await grantRows();
		const reserved = `agrun.v1.${"0a".repeat(32)}`;
		expect(await issuer.issueRoot({ ...request, idempotencyKey: reserved })).toEqual({
			ok: false,
			code: "INVALID_REQUEST",
		});
		expect(
			await delegate.issueChild({
				parentGrantId: root.grantId,
				bounds,
				delegate: { type: "user", id: "onward" },
				idempotencyKey: reserved,
			}),
		).toEqual({ ok: false, code: "INVALID_REQUEST" });
		expect(await grantRows()).toEqual(issuedRows);
		const check = {
			dispatch: { grantId: root.grantId, representedSubject: actor, audience: "writes" },
			resource: input.resource,
			permission: "document:inspect",
		};
		expect(await delegate.check(check)).toMatchObject({ code: "ALLOWED" });
		try {
			for (const [fence, code] of [
				[false, "REFUSED"],
				[{ ok: false }, "UNAVAILABLE"],
			] as const) {
				dispatchFence = fence;
				expect(await delegate.check(check)).toEqual({ code });
				expect(
					await issuer.issueRoot({ ...request, idempotencyKey: crypto.randomUUID() }),
				).toMatchObject({ code });
			}
		} finally {
			dispatchFence = undefined;
		}
		expect(errors.splice(0)).toHaveLength(1);
		const deadline = Date.now() + 500;
		const scheduled = await issuer.issueRoot({
			...request,
			idempotencyKey: crypto.randomUUID(),
			bounds: { ...bounds, notBefore: deadline + 1 },
		});
		if (!scheduled.ok) throw Error(scheduled.code);
		const scheduledCheck = {
			...check,
			dispatch: { ...check.dispatch, grantId: scheduled.grantId },
		};
		await executor.query("UPDATE identity_projection SET expires_at=? WHERE id='actor'", [
			deadline,
		]);
		try {
			anchorWaitUntil = deadline + 5;
			expect(await delegate.check(scheduledCheck)).toEqual({ code: "REFUSED" });
		} finally {
			anchorWaitUntil = 0;
			await executor.query("UPDATE identity_projection SET expires_at=NULL WHERE id='actor'");
		}
		expect(await delegate.check(scheduledCheck)).toMatchObject({ code: "ALLOWED" });
		const membershipEnd = Date.now() + 300;
		await executor.query(`UPDATE ${tables.member} SET expires_at=? WHERE resource_id=?`, [
			membershipEnd,
			input.resource.id,
		]);
		try {
			anchorWaitUntil = membershipEnd + 5;
			expect(await delegate.check(check)).toEqual({ code: "REFUSED" });
		} finally {
			anchorWaitUntil = 0;
			await executor.query(`UPDATE ${tables.member} SET expires_at=NULL WHERE resource_id=?`, [
				input.resource.id,
			]);
		}
		const missingCheck = await delegate.check({
			...check,
			resource: { type: "document", id: "missing-doc" },
		});
		const wrongTypeCheck = await delegate.check({
			...check,
			resource: { type: "folder", id: input.sourceParent.id },
		});
		const bogusExisting = await delegate.check({
			...check,
			dispatch: { ...check.dispatch, grantId: "missing-grant" },
		});
		const bogusMissing = await delegate.check({
			...check,
			dispatch: { ...check.dispatch, grantId: "missing-grant" },
			resource: { type: "document", id: "missing-doc" },
		});
		expect(missingCheck).toEqual({ code: "REFUSED" });
		expect(wrongTypeCheck).toEqual({ code: "REFUSED" });
		expect(bogusExisting).toEqual({ code: "REFUSED" });
		expect(bogusMissing).toEqual({ code: "REFUSED" });
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, eligible=0 WHERE id='owner'",
		);
		try {
			expect(await delegate.check(check)).toEqual({ code: "REFUSED" });
		} finally {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1, eligible=1 WHERE id='owner'",
			);
		}
		expect(errors).toEqual([]);
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments=? WHERE id='owner'",
			[
				JSON.stringify([
					{
						subject: owner,
						role: "ancestor_blocked",
						scope: { resource: bounds.anchors[0].resource, appliesTo: "descendants" },
					},
				]),
			],
		);
		try {
			expect(await delegate.check(check)).toMatchObject({ code: "REFUSED" });
		} finally {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1, assignments='[]' WHERE id='owner'",
			);
		}
		await executor.query(
			"INSERT INTO identity_projection (tenant_id, subject_type,id,eligible,revision,assignments,groups,attributes) VALUES ('tenant','user','onward',TRUE,1,'[]','[]','{}')",
		);
		const child = await delegate.issueChild({
			parentGrantId: root.grantId,
			bounds,
			delegate: { type: "user", id: "onward" },
			idempotencyKey: crypto.randomUUID(),
		});
		expect(child).toMatchObject({ code: "APPLIED" });
		expect(await issuer.listGrants({ role: "issuer", limit: 200 })).toMatchObject({ ok: true });
		expect(
			await issuer.narrow({ grantId: root.grantId, expectedRevision: 1, maxOnwardHops: 0 }),
		).toMatchObject({ code: "APPLIED" });
		expect(await issuer.revoke({ grantId: root.grantId })).toMatchObject({ code: "APPLIED" });
	});
	for (const profile of profiles)
		test(`public delegated write commits and replays ${profile}`, async () => {
			const input = await fixture();
			const dispatch = await delegatedGrant(
				input,
				profile,
				["title"],
				profile === "managed.update" ? 900 : 60000,
			);
			const writer = authority.forScope({ ...scope, actor: owner });
			const { action, resource, incarnationId, idempotencyKey, expectedVersion, postVersion } =
				input;
			const base = { action, resource, incarnationId, idempotencyKey };
			const update = { ...base, expectedVersion, postVersion, patch: { title: "after" } };
			const proposal = (key: string) => ({
				"protected.update": { ...base, idempotencyKey: key, postVersion, payload: {} },
				"managed.update": { ...update, idempotencyKey: key },
				"managed.updates": { idempotencyKey: key, updates: [update] },
				"managed.delete": { ...base, idempotencyKey: key, expectedVersion },
				"managed.move": { ...input, idempotencyKey: key },
			});
			const execute = (
				options: import("@rolebook/sharing").DelegatedWriteOptions,
				key: string = idempotencyKey,
			) => {
				const intents = proposal(key);
				switch (profile) {
					case "protected.update":
						return writer.withAuthorizedTransaction(
							intents["protected.update"],
							options,
							async (guard) => {
								await guard.executor.query("UPDATE document SET version='2' WHERE id=?", [
									resource.id,
								]);
								return { version: "2" };
							},
						);
					case "managed.update":
						return writer.withManagedUpdate(intents[profile], options);
					case "managed.updates":
						return writer.withManagedUpdates(intents[profile], options);
					case "managed.delete":
						return writer.withManagedDelete(intents[profile], options);
					case "managed.move":
						return writer.withManagedMove(intents[profile], options);
				}
			};
			const auditCount = async () =>
				Number(
					(await executor.query("SELECT COUNT(*) AS n FROM delegated_delegation_audit_v1")).rows[0]
						?.n,
				);
			const beforeAudit = await auditCount();
			const voidKey = crypto.randomUUID();
			const failed = await execute(
				{ dispatch: { ...dispatch, grantId: "missing" } },
				voidKey,
			).catch((error) => error);
			expect(failed.code).toBe("REFUSED");
			if (!failed.attemptHandle) throw Error("missing refused handle");
			const absent = { attemptHandle: failed.attemptHandle, intent: proposal(voidKey)[profile] };
			expect(await http(owner.id).resolveOutcome({ ...absent, intent: null })).toEqual({
				status: "conflict",
			});
			expect(await http(owner.id).resolveOutcome(absent)).toEqual({ status: "void" });
			// An agent-run key belongs to agent runs: no handle, no rows and no effect.
			const reserved = `agrun.v1.${"0a".repeat(32)}`;
			const durable = async () =>
				(
					await executor.query(
						`SELECT (SELECT COUNT(*) FROM delegated_delegated_outcome_v1) AS outcomes,
							(SELECT COUNT(*) FROM delegated_decision_event_v1) AS decisions,
							(SELECT version FROM document WHERE id=?) AS version`,
						[resource.id],
					)
				).rows[0];
			const beforeReserved = await durable();
			for (const options of [{ dispatch }, { dispatch, attemptHandle: failed.attemptHandle }]) {
				const refused = await execute(options, reserved).catch((error) => error);
				expect(refused).toMatchObject({ name: "DelegatedWriteError", code: "REFUSED" });
				expect(refused.attemptHandle).toBeUndefined();
			}
			expect(await durable()).toEqual(beforeReserved);
			const { attemptHandle, receipt, status } = await execute({ dispatch });
			expect(
				await createSqliteProtectedWriteReceipts({ receiptRoute: authority.receiptRoute() })
					.forScope({ ...scope, actor: owner })
					.lookup({ idempotencyKey }),
			).toEqual(receipt);
			expect(await auditCount()).toBe(beforeAudit);
			expect(status).toBe("committed");
			if (!attemptHandle) throw new Error("Missing attempt handle");
			const intent = proposal(idempotencyKey)[profile];
			const api = http(owner.id);
			expect(await api.resolveOutcome({ attemptHandle, intent })).toEqual({
				status: "receipt",
				receipt,
			});
			expect(
				await api.resolveOutcome({ attemptHandle, intent: { ...intent, idempotencyKey: "other" } }),
			).toEqual({ status: "conflict" });
			expect(await api.resolveOutcome({ attemptHandle, intent: null })).toEqual({
				status: "conflict",
			});
			if (profile === "managed.update") {
				epochSequence = "2";
				try {
					expect(await api.resolveOutcome({ attemptHandle, intent })).toEqual({
						status: "unavailable",
					});
				} finally {
					epochSequence = "1";
				}
			}
			const store = adapter.delegation;
			if (!store) throw new Error("Missing delegation store");
			if (profile === "managed.update") await Bun.sleep(925);
			else
				await withImmediateRetry(executor, async (tx) => {
					const input = {
						session: await store.grantSession(tx),
						tenantId: scope.tenantId,
						trustedActor: actor,
						dispatch: { mode: "direct" as const },
						grantId: dispatch.grantId,
					};
					const changed =
						profile === "managed.updates"
							? await service.narrow({
									...input,
									policy,
									expectedRevision: 1,
									request: { maxOnwardHops: 0 },
								})
							: await service.revoke(input);
					expect(changed.ok).toBe(true);
				});
			expect(await execute({ dispatch, attemptHandle })).toEqual({
				status: "replayed",
				attemptHandle,
				receipt,
			});
			const events = await store.decisionEvents.read({ tenantId: scope.tenantId, limit: 200 });
			expect(
				events.filter((event) => event.delegationChain?.[0]?.grantId === dispatch.grantId),
			).toMatchObject([{ actor: owner, subject: actor, operation: profile }]);
		});
	test("losing the delegated outcome rolls back the native effect, paired journals, decision and outbox", async () => {
		const input = await fixture(),
			dispatch = await delegatedGrant(input, "protected.update");
		const { resource, incarnationId, idempotencyKey, postVersion, action } = input;
		const key = delegatedLookupKey({
			tenantId: scope.tenantId,
			actor: owner,
			representedSubject: actor,
			profile: "protected.update",
			idempotencyKey,
		});
		const counts = async () =>
			Promise.all(
				[
					"move_receipt_v1",
					"move_outbox_v1",
					"delegated_delegated_outcome_v1",
					"delegated_decision_event_v1",
					"delegated_delegation_audit_v1",
				].map(async (table) =>
					Number((await executor.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]?.n),
				),
			);
		const before = await counts();
		let inserted = false;
		await expect(
			authority
				.forScope({ ...scope, actor: owner })
				.withAuthorizedTransaction(
					{ resource, incarnationId, idempotencyKey, postVersion, action, payload: {} },
					{ dispatch },
					async (guard) => {
						await guard.executor.query("UPDATE document SET version='2' WHERE id=?", [resource.id]);
						await guard.executor.query(
							"INSERT INTO delegated_delegated_outcome_v1 (lookup_key,attempt,tenant_id,actor_type,actor_id,subject_type,subject_id,mode,profile,intent_digest,kind,authority_epoch,recorded_at) VALUES (?,0,'tenant','user','owner','user','actor','delegated','protected.update',?,'void','epoch',0)",
							[key, `sha256:${"0".repeat(64)}`],
						);
						inserted = true;
						return { updated: true };
					},
				),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(inserted).toBe(true);
		expect(await counts()).toEqual(before);
		expect(
			(await executor.query("SELECT version FROM document WHERE id=?", [resource.id])).rows[0]
				?.version,
		).toBe("1");
	});
	test("delegated attempt keys are validated before scoping a writer", () => {
		for (const key of [undefined, "", []])
			expect(() =>
				makeAuthority({ delegatedAttempts: { ...delegatedAttempts, key: key as string } }),
			).toThrow(TypeError);
	});
	test("public delegated batch admits 32 targets and 256 expanded fields, rejecting either excess before writes", async () => {
		const extra = Array.from({ length: 8 }, (_, i) => `edit${i}`);
		const fields = ["title", ...extra];
		const inputs = [];
		for (let i = 0; i < 32; i++) inputs.push(await fixture());
		const first = inputs[0];
		if (!first) throw new Error("Missing first document");
		for (const input of inputs)
			await executor.query("UPDATE document SET parent_id=? WHERE id=?", [
				first.sourceParent.id,
				input.resource.id,
			]);
		const dispatch = await delegatedGrant(first, "managed.updates", fields);
		for (const field of extra)
			await executor.query(`ALTER TABLE document ADD COLUMN ${field} text NOT NULL DEFAULT ''`);
		try {
			const batchAuthority = makeAuthority({
				delegatedAttempts,
				delegatedWriteAuthority,
				maxLifetimeMs: 30000,
				managed: {
					target: { ...managed.target, userColumns: [...managed.target.userColumns, ...extra] },
					fields: fields.map((field) => ({ field, column: field, codec: "text" })),
				},
			});
			const writer = batchAuthority.forScope({ ...scope, actor: owner });
			const patch = Object.fromEntries(fields.slice(0, 8).map((field) => [field, "after"]));
			const updates = inputs.map(
				({ action, resource, incarnationId, expectedVersion, postVersion }) => ({
					action,
					resource,
					incarnationId,
					expectedVersion,
					postVersion,
					patch,
				}),
			);
			const idempotencyKey = crypto.randomUUID();
			expect(() =>
				writer.withManagedUpdates(
					{ idempotencyKey, updates: [...updates, ...updates.slice(0, 1)] },
					{ dispatch },
				),
			).toThrow("32");
			const over = updates.map((update, i) =>
				i === 0 ? { ...update, patch: { ...patch, edit7: "after" } } : update,
			);
			await expect(
				writer.withManagedUpdates({ idempotencyKey, updates: over }, { dispatch }),
			).rejects.toMatchObject({ code: "REFUSED" });
			const decisionCount = async () =>
				Number(
					(await executor.query("SELECT COUNT(*) AS n FROM delegated_decision_event_v1")).rows[0]
						?.n,
				);
			const initialDecisions = await decisionCount();
			const key = delegatedLookupKey({
				tenantId: scope.tenantId,
				actor: owner,
				representedSubject: dispatch.representedSubject,
				profile: "managed.updates",
				idempotencyKey,
			});
			fenceHook = async (tx) => {
				fenceHook = undefined;
				await tx.query(
					"INSERT INTO delegated_delegated_outcome_v1 (lookup_key,attempt,tenant_id,actor_type,actor_id,subject_type,subject_id,mode,profile,intent_digest,kind,authority_epoch,recorded_at) VALUES (?,0,'tenant','user','owner','user','actor','delegated','managed.updates',?,'void','epoch',0)",
					[key, `sha256:${"0".repeat(64)}`],
				);
			};
			try {
				batchStatements = [];
				await expect(
					writer.withManagedUpdates({ idempotencyKey, updates }, { dispatch }),
				).rejects.toMatchObject({ code: "UNAVAILABLE" });
				expect(
					batchStatements.filter(
						(sql) => sql.startsWith("INSERT INTO") && sql.includes("decision_event_v1"),
					),
				).toHaveLength(32);
				expect(await decisionCount()).toBe(initialDecisions);
			} finally {
				fenceHook = undefined;
			}
			batchStatements = [];
			const result = await writer.withManagedUpdates({ idempotencyKey, updates }, { dispatch });
			expect(result.status).toBe("committed");
			const firstGeneration = batchStatements.findIndex(
				(sql) => sql.startsWith("INSERT INTO") && sql.includes("principal_generation"),
			);
			expect(firstGeneration).toBeGreaterThan(0);
			// The initial authority phase ends at the first business effect. The seal later rechecks the held fences.
			const effect = batchStatements.findIndex((sql) =>
				/^UPDATE\s+.*document.*\sSET\s/is.test(sql),
			);
			expect(effect).toBeGreaterThan(firstGeneration);
			expect(
				batchStatements
					.slice(firstGeneration, effect)
					.filter((sql) => sql.includes("identity_projection") || sql.includes("WHERE singleton")),
			).toEqual([]);
			const decisions = (
				await executor.query(
					"SELECT resource_id, payload FROM delegated_decision_event_v1 WHERE operation='managed.updates'",
				)
			).rows.filter(
				(row) => JSON.parse(String(row.payload)).delegationChain[0].grantId === dispatch.grantId,
			);
			expect(decisions.map((row) => row.resource_id).sort()).toEqual(
				updates.map((update) => update.resource.id).sort(),
			);
			expect(
				await createSqliteProtectedWriteReceipts({ receiptRoute: batchAuthority.receiptRoute() })
					.forScope({ ...scope, actor: owner })
					.lookup({ idempotencyKey }),
			).toEqual(result.receipt);
		} finally {
			batchStatements = undefined;
			for (const field of extra) await executor.query(`ALTER TABLE document DROP COLUMN ${field}`);
		}
	}, 60000);
	publicWriteJournalCases(async () => {
		const input = await fixture();
		const b = await delegatedGrant(input, "protected.update"),
			a = { ...b, representedSubject: { type: "user", id: "alt" } };
		const writer = authority.forScope({ ...scope, actor: owner });
		const { action, resource, incarnationId, idempotencyKey, postVersion } = input;
		const intent = { action, resource, incarnationId, idempotencyKey, postVersion, payload: {} };
		const identity = {
			tenantId: scope.tenantId,
			actor: owner,
			representedSubject: b.representedSubject,
			profile: "protected.update" as const,
			idempotencyKey,
		};
		const lookupKey = delegatedLookupKey(identity);
		const callback = async (
			guard: Parameters<Parameters<typeof writer.withAuthorizedTransaction>[1]>[0],
		) => {
			await guard.executor.query("UPDATE document SET version='2' WHERE id=?", [resource.id]);
			return { updated: true };
		};
		const sealer = createDelegatedAttemptSealer({
			...delegatedAttempts,
			authority: {
				application: "tests",
				environment: "move",
				authoritySet: "sharing",
				tenant: scope.tenantId,
			},
		});
		return {
			run: (subject, changed, token) =>
				writer.withAuthorizedTransaction(
					changed ? { ...intent, payload: { different: true } } : intent,
					{ dispatch: subject === "A" ? a : b, ...(token && { attemptHandle: token }) },
					callback,
				),
			async voidA() {
				const token = await sealer.issue(
					{ ...identity, representedSubject: a.representedSubject },
					intent,
				);
				if (!token) throw new Error("Missing token");
				expect(await writer.resolveOutcome(token)).toEqual({ status: "void" });
			},
			async direct() {
				await writer.withAuthorizedTransaction(intent, callback);
			},
			async damage(kind) {
				if (kind === "orphan")
					await executor.query("DELETE FROM delegated_delegated_outcome_v1 WHERE lookup_key=?", [
						lookupKey,
					]);
				if (kind === "void")
					await executor.query(
						"UPDATE delegated_delegated_outcome_v1 SET kind='void',receipt=NULL,witness=NULL,effect_deadline=NULL WHERE lookup_key=?",
						[lookupKey],
					);
				if (kind === "disagree")
					await executor.query(
						"UPDATE delegated_delegated_outcome_v1 SET receipt='{}' WHERE lookup_key=?",
						[lookupKey],
					);
			},
		};
	});
	test("public delegated flat move rolls back a delegate destination veto", async () => {
		const input = await fixture(),
			dispatch = await delegatedGrant(input, "managed.move");
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1,assignments=? WHERE id='owner'",
			[
				JSON.stringify([
					{
						subject: owner,
						role: "parent_blocked",
						scope: {
							resource: { type: "folder", id: input.destinationParent.id },
							appliesTo: "self",
						},
					},
				]),
			],
		);
		try {
			await expect(
				authority.forScope({ ...scope, actor: owner }).withManagedMove(input, { dispatch }),
			).rejects.toMatchObject({ code: "REFUSED" });
			await rollbackEvidence(input);
		} finally {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1,assignments='[]' WHERE id='owner'",
			);
		}
	});
	async function state(id: string) {
		return (
			await executor.query(`SELECT * FROM main.document WHERE tenant_id='tenant' AND id=?`, [id])
		).rows[0];
	}
	async function rollbackEvidence(input: Awaited<ReturnType<typeof fixture>>) {
		expect(await state(input.resource.id)).toMatchObject({
			version: "1",
			parent_id: input.sourceParent.id,
			title: "before",
		});
		expect(await authority.forScope(scope).lookupManagedMoveReceipt(input)).toBeUndefined();
		expect(
			(
				await executor.query(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows,
		).toHaveLength(0);
	}

	// RA-20 / CS-7 through the public flow. The adapter's own guard (`managedMovePolicyShape`,
	// unit-tested in managed-move-shape.test.ts) is defence in depth: no Sharing definition can carry
	// a recursive parent or child type, because `defineSharing()` refuses it first, so neither a
	// draft, nor an activation of a version another writer stored, nor a new instance can reach it.
	test("a recursive parent or child policy is refused before activation or any move effect; flat moves continue", async () => {
		const input = await fixture();
		const before = await state(input.resource.id);
		const pointer = await store.readActivePointer();
		const operator = { type: "user", id: "operator" } as const;
		for (const type of ["folder", "document"] as const) {
			const recursive = definePolicy({
				version: `managed-move-recursive-${type}`,
				resources: {
					...policy.resources,
					[type]: { ...policy.resources[type], recursive: true },
				},
				roles: policy.roles,
			} as never);
			const message = `Sharing resource type document cannot be or sit below the recursive resource type ${type}`;
			// The production boundary: no definition, so no versioned instance and no adapter.
			expect(() =>
				defineSharing({
					policy: recursive,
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
			).toThrow(message);
			expect(await sharing.policies.saveDraft({ policy: recursive, actor: operator })).toEqual({
				ok: false,
				code: "DEFINITION_INCOMPATIBLE",
				reason: message,
			});
			// A version stored through the store contract by another writer cannot be activated.
			const digest = policyDigest(recursive);
			const createdAt = new Date();
			expect(
				await store.saveVersion({
					version: {
						digest,
						document: canonicalPolicyJson(recursive),
						createdAt,
						createdBy: operator,
					},
					audit: {
						id: crypto.randomUUID(),
						action: "policy.version_saved",
						digest,
						actor: operator,
						occurredAt: createdAt,
					},
				}),
			).toBe("saved");
			expect(
				await sharing.policies.publish({
					digest,
					expectedGeneration: pointer.generation,
					actor: operator,
				}),
			).toEqual({ ok: false, code: "DEFINITION_INCOMPATIBLE" });
		}
		expect(await store.readActivePointer()).toEqual(pointer);
		expect(sharing.current()).toMatchObject({
			generation: pointer.generation,
			digest: pointer.digest,
		});
		expect(await state(input.resource.id)).toEqual(before);
		await rollbackEvidence(input);
		// The flat baseline still moves under the active policy.
		const committed = await authority.forScope(scope).withManagedMove(input);
		expect(committed.status).toBe("committed");
		expect(await state(input.resource.id)).toMatchObject({
			version: "2",
			parent_id: input.destinationParent.id,
		});
	});

	test("a managed move commits with the access-change delivery trigger installed, and refuses an altered one", async () => {
		const input = await fixture();
		await applyAccessChangeDeliveryMigrations(executor, {
			tablePrefix: "deliverymove",
			resources: [descriptor],
		});
		const trigger = `${tables.audit}_delivery_position`;
		try {
			const committed = await authority.forScope(scope).withManagedMove(input);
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
			const next = await fixture();
			await expect(authority.forScope(scope).withManagedMove(next)).rejects.toThrow("triggers");
		} finally {
			await executor.query(`DROP TRIGGER IF EXISTS main.${trigger}`);
		}
	});

	test("combined move receipt survives quarantine and attributed/unattributed operator history", async () => {
		const input = await fixture();
		const committed = await authority.forScope(scope).withManagedMove(input);
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: "move",
			environmentId: "move",
			operator: { type: "user", id: "operator" },
		});
		const unattributed = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: "move",
			environmentId: "move",
		});
		const eventId = committed.receipt.receiptId;
		const token = await worker.claimForInspection({ eventId, leaseMs: 30000 });
		if (!token) throw new Error("Missing committed move event");
		const before = (
			await executor.query("SELECT payload FROM move_outbox_v1 WHERE event_id=?", [eventId])
		).rows;
		const dead = await worker.quarantine(token, { reason: "combined acceptance" });
		if (!dead) throw new Error("Move event was not quarantined");
		expect(await worker.quarantine(token, { reason: "stale" })).toBeUndefined();
		expect(await unattributed.requeue(dead)).toBe(true);
		expect(await unattributed.requeue(dead)).toBe(false);
		const actions = await worker.inspectOperatorActions({ eventId, limit: 10 });
		expect(actions).toHaveLength(2);
		if (!actions[0] || !actions[1]) throw new Error("Missing operator history");
		expect(actions[0]).toMatchObject({
			action: "quarantine",
			operator: { type: "user", id: "operator" },
			reason: "combined acceptance",
			generation: dead.generation,
		});
		expect(actions[1]).toMatchObject({
			action: "requeue",
			operator: null,
			reason: null,
			generation: (BigInt(dead.generation) + 1n).toString(),
		});
		expect(
			await worker.inspectOperatorActions({ eventId, limit: 10, afterGeneration: dead.generation }),
		).toEqual([actions[1]]);
		expect(
			(await executor.query("SELECT payload FROM move_outbox_v1 WHERE event_id=?", [eventId])).rows,
		).toEqual(before);
		expect(await authority.forScope(scope).withManagedMove(input)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		expect(await authority.forScope(scope).lookupManagedMoveReceipt(input)).toEqual(
			committed.receipt,
		);
		expect(await worker.inspectOperatorActions({ eventId, limit: 10 })).toEqual(actions);
		const recovered = await worker.claimForInspection({ eventId, leaseMs: 30000 });
		if (!recovered) throw new Error("Move event was not requeued");
		expect(await worker.acknowledge(token)).toBe(false);
		expect(await worker.retry(recovered, { delayMs: 0 })).toBe(true);
		let delivered = 0;
		const delivery = createSqliteProtectedWriteDeliveryWorker({
			executor,
			tablePrefix: "move",
			environmentId: "move",
			batchSize: 32,
			leaseMs: 30000,
			deliveryTimeoutMs: 5000,
			async deliver(event) {
				if (event.eventId !== eventId) return { status: "unresolved" };
				expect(event.environmentId).toBe("move");
				expect(await authority.forScope(scope).lookupManagedMoveReceipt(input)).toEqual(
					committed.receipt,
				);
				delivered++;
				return { status: "delivered" };
			},
		});
		expect((await delivery.runOnce()).outcomes).toContainEqual({
			environmentId: "move",
			eventId,
			generation: (BigInt(recovered.generation) + 2n).toString(),
			status: "acknowledged",
		});
		expect(delivered).toBe(1);
		expect(await worker.acknowledge(recovered)).toBe(false);
		expect(await worker.inspectOperatorActions({ eventId, limit: 10 })).toEqual(actions);
	});

	test("managed move commits exact reparent, preserves direct grants, and replays before live state", async () => {
		const input = await fixture(),
			before = await state(input.resource.id);
		const ownerBefore = (
			await executor.query(`SELECT * FROM ${tables.owner} WHERE resource_id=?`, [input.resource.id])
		).rows;
		const memberBefore = (
			await executor.query(`SELECT * FROM ${tables.member} WHERE resource_id=?`, [
				input.resource.id,
			])
		).rows;
		const committed = await authority.forScope(scope).withManagedMove(input);
		expect(committed.status).toBe("committed");
		expect(await state(input.resource.id)).toMatchObject({
			version: "2",
			parent_id: input.destinationParent.id,
			title: "before",
		});
		expect(String((await state(input.resource.id))?.rolebook_sharing_revision)).toBe(
			(BigInt(String(before?.rolebook_sharing_revision)) + 1n).toString(),
		);
		expect(
			(
				await executor.query(`SELECT * FROM ${tables.owner} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows,
		).toEqual(ownerBefore);
		expect(
			(
				await executor.query(`SELECT * FROM ${tables.member} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows,
		).toEqual(memberBefore);
		expect(committed.receipt.result).toMatchObject({
			sourceParent: input.sourceParent,
			destinationParent: input.destinationParent,
			version: "2",
			incarnationId: input.incarnationId,
		});
		expect(
			(
				await executor.query("SELECT 1 FROM move_outbox_v1 WHERE receipt_id=?", [
					committed.receipt.receiptId,
				])
			).rows,
		).toHaveLength(1);
		expect(
			(
				await executor.query(
					`SELECT 1 FROM ${tables.audit} WHERE resource_id=? AND action='resource.moved'`,
					[input.resource.id],
				)
			).rows,
		).toHaveLength(1);
		await executor.query(
			`UPDATE identity_projection SET eligible=0,revision=revision+1 WHERE id='actor'`,
		);
		await executor.query(`UPDATE main.folder SET incarnation='recreated',version='3' WHERE id=?`, [
			input.sourceParent.id,
		]);
		expect(await authority.forScope(scope).withManagedMove(input)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		expect(await authority.forScope(scope).lookupManagedMoveReceipt(input)).toEqual(
			committed.receipt,
		);
		await expect(
			authority.forScope(scope).withManagedMove({ ...input, postVersion: "3" }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		for (const overrides of [
			{ authorityEpoch: "other" },
			{ managedMove: { ...managedMove, sourceAction: "accept" } },
		])
			await expect(
				makeAuthority(overrides).forScope(scope).lookupManagedMoveReceipt(input),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});
	test("managed move requires both parent actions and child resource-wide authorization", async () => {
		for (const options of [
			{ source: false },
			{ destination: false },
			{ memberRole: "field_member" },
		]) {
			const input = await fixture(options);
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toMatchObject({
				code: "PROTECTED_WRITE_DENIED",
			});
			await rollbackEvidence(input);
		}
		const input = await fixture();
		await executor.query(`UPDATE main.folder SET enabled=0 WHERE id=?`, [
			input.destinationParent.id,
		]);
		await expect(authority.forScope(scope).withManagedMove(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_DENIED",
		});
		await rollbackEvidence(input);
	});
	test("managed move rejects stale parent incarnation/version, stale child, missing/foreign parent and no-op", async () => {
		for (const change of [
			"parent-version",
			"parent-incarnation",
			"child-version",
			"missing",
			"foreign",
			"source",
		]) {
			const input = await fixture();
			const changed =
				change === "parent-version"
					? { ...input, destinationParent: { ...input.destinationParent, version: "old" } }
					: change === "parent-incarnation"
						? { ...input, destinationParent: { ...input.destinationParent, incarnationId: "old" } }
						: change === "child-version"
							? { ...input, expectedVersion: "old" }
							: change === "source"
								? {
										...input,
										sourceParent: input.destinationParent,
										destinationParent: input.sourceParent,
									}
								: {
										...input,
										destinationParent: { ...input.destinationParent, id: "not-in-this-tenant" },
									};
			if (change === "foreign")
				await executor.query(
					`INSERT INTO main.folder(tenant_id,id,version,incarnation,label,enabled,quota,expires_at) VALUES('foreign','not-in-this-tenant','1',?,'foreign',1,1,NULL)`,
					[input.destinationParent.incarnationId],
				);
			await expect(authority.forScope(scope).withManagedMove(changed)).rejects.toBeDefined();
			await rollbackEvidence(input);
		}
		const input = await fixture();
		expect(() =>
			authority
				.forScope(scope)
				.withManagedMove({ ...input, destinationParent: input.sourceParent }),
		).toThrow("distinct parents");
		expect(() => authority.forScope(scope).withManagedMove({ ...input, postVersion: "1" })).toThrow(
			"new version",
		);
	});
	test("managed move reauthorizes child after movement and rejects fabricated projected ancestry", async () => {
		const denied = await fixture({ postDeny: true });
		await expect(authority.forScope(scope).withManagedMove(denied)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_DENIED",
		});
		await rollbackEvidence(denied);
		const forged = await fixture();
		lieAncestry = true;
		try {
			await expect(authority.forScope(scope).withManagedMove(forged)).rejects.toMatchObject({
				code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
			});
		} finally {
			lieAncestry = false;
		}
		await rollbackEvidence(forged);
	});
	test("managed move checks parent and identity again after lifecycle DML and final fact fences", async () => {
		for (const kind of ["parent", "identity"]) {
			const input = await fixture();
			let sawMoved = false;
			fenceHook = async (tx) => {
				const row = (
					await tx.query(`SELECT parent_id FROM main.document WHERE id=?`, [input.resource.id])
				).rows[0];
				if (row?.parent_id === input.destinationParent.id) {
					sawMoved = true;
					if (kind === "parent")
						await tx.query(`UPDATE main.folder SET version='changed' WHERE id=?`, [
							input.destinationParent.id,
						]);
					else
						await tx.query("UPDATE identity_projection SET revision=revision+1 WHERE id='actor'");
				}
			};
			try {
				await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
			} finally {
				fenceHook = undefined;
			}
			expect(sawMoved).toBe(true);
			await rollbackEvidence(input);
		}
	});
	test.each(["parent", "identity", "membership"] as const)(
		"managed move seals original %s expiry after reparenting",
		async (kind) => {
			const input = await fixture();
			const deadline = Date.now() + 1000,
				expiry = deadline;
			if (kind === "parent")
				await executor.query(`UPDATE main.folder SET expires_at=? WHERE id=?`, [
					expiry,
					input.sourceParent.id,
				]);
			else if (kind === "identity")
				await executor.query("UPDATE identity_projection SET expires_at=? WHERE id='actor'", [
					expiry,
				]);
			else
				await executor.query(`UPDATE ${tables.member} SET expires_at=? WHERE resource_id=?`, [
					expiry,
					input.resource.id,
				]);
			let sawMoved = false;
			fenceHook = async (tx) => {
				if (
					(await tx.query(`SELECT parent_id FROM main.document WHERE id=?`, [input.resource.id]))
						.rows[0]?.parent_id === input.destinationParent.id
				) {
					sawMoved = true;
					await new Promise((resolve) =>
						setTimeout(resolve, Math.max(1, deadline - Date.now() + 30)),
					);
				}
			};
			try {
				await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
			} finally {
				fenceHook = undefined;
			}
			expect(sawMoved).toBe(true);
			await rollbackEvidence(input);
		},
	);
	test("managed move captures immutable intent and rejects mutable accessors and forged modes", async () => {
		const input = await fixture();
		const pending = authority.forScope(scope).withManagedMove(input);
		input.destinationParent.id = crypto.randomUUID();
		const completed = await pending;
		expect(completed.status).toBe("committed");
		expect((await state(input.resource.id))?.parent_id).not.toBe(input.destinationParent.id);
		const other = await fixture();
		let reads = 0;
		expect(() =>
			authority.forScope(scope).withManagedMove({
				...other,
				get destinationParent() {
					reads++;
					return other.destinationParent;
				},
			}),
		).toThrow("data properties");
		expect(reads).toBe(0);
		expect(() =>
			authority.forScope(scope).withManagedMove({ ...other, idempotencyKey: "\ud800" }),
		).toThrow("Unicode");
		expect(() =>
			authority
				.forScope(scope)
				.withManagedMove({ ...other, payload: { mode: "protected.update.v1" } } as never),
		).toThrow("Unknown");
		expect(() => makeAuthority({ managed: undefined } as never)).toThrow(
			"requires a managed descriptor",
		);
		expect(() =>
			makeAuthority({ managedMove: undefined } as never)
				.forScope(scope)
				.withManagedMove(other),
		).toThrow("not configured");
	});

	test("managed move requires whole-parent actions and supports fenced group assignments", async () => {
		const fieldOnly = await fixture();
		await executor.query(
			"UPDATE identity_projection SET assignments=?,revision=revision+1 WHERE id='actor'",
			[
				JSON.stringify(
					[fieldOnly.sourceParent, fieldOnly.destinationParent].map((p) => ({
						subject: actor,
						role: "parent_field",
						scope: { resource: { type: "folder", id: p.id }, appliesTo: "self" },
					})),
				),
			],
		);
		await expect(authority.forScope(scope).withManagedMove(fieldOnly)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_DENIED",
		});
		await rollbackEvidence(fieldOnly);
		for (const revoked of [false, true]) {
			const input = await fixture();
			const team = { type: "team", id: "movers" };
			await executor.query(
				"UPDATE identity_projection SET assignments=?,groups=?,revision=revision+1 WHERE id='actor'",
				[
					JSON.stringify(
						[input.sourceParent, input.destinationParent].map((p) => ({
							subject: team,
							role: "parent_admin",
							scope: { resource: { type: "folder", id: p.id }, appliesTo: "self" },
						})),
					),
					JSON.stringify([team]),
				],
			);
			if (revoked)
				fenceHook = async (tx) => {
					if (
						(await tx.query(`SELECT parent_id FROM main.document WHERE id=?`, [input.resource.id]))
							.rows[0]?.parent_id === input.destinationParent.id
					)
						await tx.query(
							"UPDATE identity_projection SET groups='[]',revision=revision+1 WHERE id='actor'",
						);
				};
			try {
				if (revoked)
					await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
				else
					expect((await authority.forScope(scope).withManagedMove(input)).status).toBe("committed");
			} finally {
				fenceHook = undefined;
			}
			if (revoked) await rollbackEvidence(input);
		}
	});
	test("managed parent scalar projection preserves exact safe integers and nullable fields, rejects overflow", async () => {
		const safe = await fixture();
		await executor.query(`UPDATE main.folder SET quota=?,label=NULL WHERE id=?`, [
			"9007199254740991",
			safe.sourceParent.id,
		]);
		expect((await authority.forScope(scope).withManagedMove(safe)).status).toBe("committed");
		const overflow = await fixture();
		await executor.query(`UPDATE main.folder SET quota=? WHERE id=?`, [
			"9007199254740992",
			overflow.sourceParent.id,
		]);
		await expect(authority.forScope(scope).withManagedMove(overflow)).rejects.toBeDefined();
		await rollbackEvidence(overflow);
		const badCodec = await fixture();
		const mismatched = makeAuthority({
			managedMove: {
				...managedMove,
				parent: {
					...managedMove.parent,
					fields: [{ field: "enabled", column: "enabled", codec: "text" }],
				},
			},
		});
		await expect(mismatched.forScope(scope).withManagedMove(badCodec)).rejects.toThrow(
			"codec/schema",
		);
		await rollbackEvidence(badCodec);
	});
	test("managed move reconciles ambiguous commit with no second lifecycle event", async () => {
		const input = await fixture();
		loseCommitAcknowledgement = true;
		await expect(authority.forScope(scope).withManagedMove(input)).rejects.toMatchObject({
			code: "COMMIT_OUTCOME_UNKNOWN",
		});
		const receipt = await authority.forScope(scope).lookupManagedMoveReceipt(input);
		expect(receipt).toBeDefined();
		if (!receipt) throw new Error("Missing committed receipt");
		const replay = await authority.forScope(scope).withManagedMove(input);
		expect(replay.status).toBe("replayed");
		expect(replay.receipt).toEqual(receipt);
		expect(
			(
				await executor.query(
					`SELECT 1 FROM ${tables.audit} WHERE resource_id=? AND action='resource.moved'`,
					[input.resource.id],
				)
			).rows,
		).toHaveLength(1);
	});
	test("managed move rejects parent views and schema drift but recovers committed history", async () => {
		const done = await fixture();
		const receipt = (await authority.forScope(scope).withManagedMove(done)).receipt;
		await executor.query(`CREATE VIEW folder_view AS SELECT * FROM main.folder`);
		try {
			const fresh = await fixture();
			const views = makeAuthority({
				managedMove: { ...managedMove, parent: { ...managedMove.parent, table: "folder_view" } },
			});
			await expect(views.forScope(scope).withManagedMove(fresh)).rejects.toThrow(
				"ordinary permanent",
			);
			await rollbackEvidence(fresh);
		} finally {
			await executor.query("DROP VIEW folder_view");
		}
		await executor.query(`ALTER TABLE main.folder ADD COLUMN schema_drift TEXT`);
		try {
			const fresh = await fixture();
			await expect(authority.forScope(scope).withManagedMove(fresh)).rejects.toThrow("projection");
			expect(await authority.forScope(scope).withManagedMove(done)).toEqual({
				status: "replayed",
				receipt,
			});
			await rollbackEvidence(fresh);
		} finally {
			await executor.query(`ALTER TABLE main.folder DROP COLUMN schema_drift`);
		}
	});

	test("managed parent admission rejects triggers and generated projections", async () => {
		const triggered = await fixture();
		await executor.query(
			"CREATE TRIGGER parent_side_effect AFTER UPDATE ON folder BEGIN SELECT 1; END",
		);
		try {
			await expect(authority.forScope(scope).withManagedMove(triggered)).rejects.toThrow(
				"triggers",
			);
			await rollbackEvidence(triggered);
		} finally {
			await executor.query("DROP TRIGGER parent_side_effect");
		}
		await executor.query(
			"ALTER TABLE folder ADD COLUMN generated_label TEXT GENERATED ALWAYS AS (label) VIRTUAL",
		);
		try {
			const input = await fixture();
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toThrow("projection");
			await rollbackEvidence(input);
		} finally {
			await executor.query("ALTER TABLE folder DROP COLUMN generated_label");
		}
	});
	test("managed move rolls back changes to unmapped exact text bytes", async () => {
		const input = await fixture();
		await executor.query("UPDATE folder SET label=? WHERE id=?", [
			"prefix\u0000before",
			input.sourceParent.id,
		]);
		fenceHook = async (tx) => {
			if (
				(await tx.query("SELECT parent_id FROM document WHERE id=?", [input.resource.id])).rows[0]
					?.parent_id === input.destinationParent.id
			)
				await tx.query("UPDATE folder SET label=? WHERE id=?", [
					"prefix\u0000after",
					input.sourceParent.id,
				]);
		};
		try {
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
		} finally {
			fenceHook = undefined;
		}
		await rollbackEvidence(input);
	});
	test("managed move holds writer ownership through parent and final state checks", async () => {
		const input = await fixture();
		// Bun and libSQL bundle separate SQLite libraries. Their in-process POSIX locks
		// cannot coordinate safely; use an independent process for this competing writer.
		const compete = () => {
			const child = spawnSync(
				process.execPath,
				[
					"--eval",
					`import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
try {
  db.exec("PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON");
  const results = [
    ["UPDATE folder SET enabled=0 WHERE id=?", [process.argv[2]]],
    ["ALTER TABLE folder ADD COLUMN racing_column TEXT", []],
  ].map(([sql, values]) => {
    try { db.query(sql).run(...values); return null; }
    catch (error) { return error.code ?? String(error); }
  });
  console.log(JSON.stringify(results));
} finally { db.close(); }`,
					path,
					input.destinationParent.id,
				],
				{ encoding: "utf8", timeout: 5000 },
			);
			expect(child.error).toBeUndefined();
			expect(child.status).toBe(0);
			return JSON.parse(child.stdout) as unknown;
		};
		let checked = false;
		fenceHook = async (tx) => {
			if (
				!checked &&
				(await tx.query("SELECT parent_id FROM document WHERE id=?", [input.resource.id])).rows[0]
					?.parent_id === input.destinationParent.id
			) {
				checked = true;
				expect(compete()).toEqual(["SQLITE_BUSY", "SQLITE_BUSY"]);
			}
		};
		try {
			expect((await authority.forScope(scope).withManagedMove(input)).status).toBe("committed");
			expect(checked).toBe(true);
			// The identical writes must succeed after commit, proving the failures above
			// came from the held writer lock, not a broken subprocess or SQL statement.
			expect(compete()).toEqual([null, null]);
		} finally {
			fenceHook = undefined;
			if (
				(await executor.query("PRAGMA table_info(folder)")).rows.some(
					(row) => row.name === "racing_column",
				)
			)
				await executor.query("ALTER TABLE folder DROP COLUMN racing_column");
		}
	});
	test("embedded NUL parent policy text never authorizes its prefix", async () => {
		const input = await fixture();
		await executor.query(
			"UPDATE identity_projection SET assignments=replace(assignments,'parent_admin','parent_label'),revision=revision+1 WHERE id='actor'",
		);
		await executor.query("UPDATE folder SET label='admin' WHERE id=?", [input.sourceParent.id]);
		await executor.query(
			"UPDATE folder SET label=CAST(X'61646D696E0064656E79' AS TEXT) WHERE id=?",
			[input.destinationParent.id],
		);
		expect(
			(
				await executor.query("SELECT hex(label) AS value FROM folder WHERE id=?", [
					input.destinationParent.id,
				])
			).rows[0]?.value,
		).toBe("61646D696E0064656E79");
		await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
		await rollbackEvidence(input);
	});
	for (const column of ["version", "incarnation"] as const)
		test(`embedded NUL parent ${column} never satisfies its prefix expectation`, async () => {
			const input = await fixture();
			await executor.query(`UPDATE folder SET ${column}=${column}||char(0)||'changed' WHERE id=?`, [
				input.destinationParent.id,
			]);
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
			await rollbackEvidence(input);
		});
	test("embedded NUL child policy text never authorizes its prefix", async () => {
		const input = await fixture({ memberRole: "label_member" });
		await executor.query(
			"UPDATE document SET title=CAST(X'6265666F72650064656E79' AS TEXT) WHERE id=?",
			[input.resource.id],
		);
		await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
		expect(
			(
				await executor.query(
					"SELECT hex(title) AS value,version,parent_id FROM document WHERE id=?",
					[input.resource.id],
				)
			).rows[0],
		).toEqual({ value: "6265666F72650064656E79", version: "1", parent_id: input.sourceParent.id });
		expect(await authority.forScope(scope).lookupManagedMoveReceipt(input)).toBeUndefined();
		expect(
			(
				await executor.query(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows,
		).toHaveLength(0);
	});
	test("fidelity rejects malformed parent or child text before native decoding", async () => {
		for (const target of ["parent", "child"] as const) {
			const input = await fixture();
			if (target === "parent")
				await executor.query("UPDATE folder SET label=CAST(X'FFFE' AS TEXT) WHERE id=?", [
					input.destinationParent.id,
				]);
			else
				await executor.query("UPDATE document SET title=CAST(X'FFFE' AS TEXT) WHERE id=?", [
					input.resource.id,
				]);
			const before = (
				await executor.query(
					"SELECT hex(title) AS title,hex(version) AS version,parent_id FROM document WHERE id=?",
					[input.resource.id],
				)
			).rows;
			const members = (
				await executor.query(`SELECT * FROM ${tables.member} WHERE resource_id=?`, [
					input.resource.id,
				])
			).rows;
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toBeDefined();
			expect(
				(
					await executor.query(
						"SELECT hex(title) AS title,hex(version) AS version,parent_id FROM document WHERE id=?",
						[input.resource.id],
					)
				).rows,
			).toEqual(before);
			expect(
				(
					await executor.query(`SELECT * FROM ${tables.member} WHERE resource_id=?`, [
						input.resource.id,
					])
				).rows,
			).toEqual(members);
			expect(await authority.forScope(scope).lookupManagedMoveReceipt(input)).toBeUndefined();
			expect(
				(
					await executor.query(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=?`, [
						input.resource.id,
					])
				).rows,
			).toHaveLength(0);
		}
	});
});
