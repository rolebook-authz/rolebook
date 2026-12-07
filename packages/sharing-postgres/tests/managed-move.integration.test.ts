import { beforeAll, afterAll, describe, expect, test } from "bun:test";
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
import { Pool } from "pg";
import { publicWriteJournalCases } from "../../sharing/tests/public-write-journals.js";
import {
	createPgExecutor,
	createPostgresSharingAdapter,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteReceipts,
	createPostgresProtectedWriteOutbox,
	createPostgresProtectedWriteDeliveryWorker,
	createResourceSharingMigrations,
	createPolicyStoreMigrations,
	createProtectedWriteMigrations,
	applyPostgresMigrations,
	sharingTables,
} from "../src/index.js";
import { withSerializableRetry, type SerializablePostgresTransaction } from "../src/sql.js";
import type { ParameterizedSqlExecutor } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";
const suite = postgresTestUrl ? describe : describe.skip;
suite("managed PostgreSQL same-tenant moves", () => {
	const schema = `moves_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 5,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema} -c statement_timeout=5000`,
	});
	let batchStatements: string[] | undefined;
	let loseCommitAcknowledgement = false;
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			let journalWritten = false;
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					batchStatements?.push(sql);
					if (sql.startsWith("INSERT INTO") && sql.includes("_receipt_v1")) journalWritten = true;
					const result = await client.query(sql, values);
					// F1 phase-aware: only the protected WRITE COMMIT (the one that recorded the receipt
					// journal) loses its acknowledgement, never the read-only preliminary route read.
					if (sql === "COMMIT" || sql === "ROLLBACK") {
						const write = journalWritten;
						journalWritten = false;
						if (sql === "COMMIT" && loseCommitAcknowledgement && write) {
							loseCommitAcknowledgement = false;
							throw new Error("Lost move commit acknowledgement");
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

	const actor = { type: "user", id: "actor" } as const,
		owner = { type: "user", id: "owner" } as const;
	const scope = { tenantId: "tenant", actor };
	let lieAncestry = false;
	let dispatchFence: unknown;
	let anchorWaitUntil = 0;
	let fenceHook: ((tx: ParameterizedSqlExecutor) => Promise<void>) | undefined;
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const descriptor = {
		delegation: { tablePrefix: "delegated", schema },
		resourceType: "document",
		table: [schema, "document"] as const,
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
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createPostgresPolicyFence({ schema }),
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
		store = createPostgresPolicyStore({ executor, schema });
	const managed = {
		target: {
			schema: schema,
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
			schema: schema,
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
		tx: SerializablePostgresTransaction,
		tenantId: string,
		ref: ResourceKey,
	) => {
		if (anchorWaitUntil > Date.now() && ref.type === "document")
			await Bun.sleep(anchorWaitUntil - Date.now());
		const table = ref.type === "folder" ? "folder" : tables.owner;
		const column = ref.type === "folder" ? "incarnation" : "incarnation_id";
		const id = ref.type === "folder" ? "id" : "resource_id";
		const row = (
			await tx.query(`SELECT ${column} AS inc FROM ${table} WHERE tenant_id=$1 AND ${id}=$2`, [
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
			tx: SerializablePostgresTransaction,
			scope: import("@rolebook/sharing").TenantContext,
			loaders: readonly string[],
		) {
			expect(loaders).toEqual(["tenant"]);
			const row = (
				await tx.query("SELECT tenant_id FROM tenant_context WHERE tenant_id=$1", [scope.tenantId])
			).rows[0];
			return { tenant: row?.tenant_id };
		},
	};
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createPostgresProtectedWriteAdapter>;
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(
			`CREATE TABLE ${schema}.folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,label TEXT,enabled BOOLEAN NOT NULL,quota BIGINT NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,id))`,
		);
		await executor.query(
			`CREATE TABLE ${schema}.document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL,title TEXT NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,parent_id) REFERENCES ${schema}.folder(tenant_id,id))`,
		);
		await executor.query("CREATE TABLE tenant_context(tenant_id TEXT PRIMARY KEY)");
		await executor.query("INSERT INTO tenant_context VALUES ('tenant')");
		await executor.query(
			`CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))`,
		);
		await executor.query(
			`INSERT INTO identity_projection VALUES ('tenant','user','actor',true,1,'[]','[]','{}',NULL),('tenant','user','owner',true,1,'[]','[]','{}',NULL)`,
		);
		for (const m of createResourceSharingMigrations(descriptor)) await executor.query(m.sql);
		for (const m of createPolicyStoreMigrations()) await executor.query(m.sql);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "move" }),
		);
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { member: "member", field_member: "field_member" },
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
		authority = createPostgresProtectedWriteAdapter({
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
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120000);
	const makeAuthority = (
		overrides: Partial<Parameters<typeof createPostgresProtectedWriteAdapter>[0]> = {},
	) =>
		createPostgresProtectedWriteAdapter({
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
				`INSERT INTO ${schema}.folder(tenant_id,id,version,incarnation,label,enabled,quota,expires_at) VALUES ('tenant',$1,'1',$2,'folder',true,1,NULL)`,
				[parent ?? "", inc ?? ""],
			);
		await executor.query(
			`INSERT INTO ${schema}.document(tenant_id,id,version,parent_id,title) VALUES ('tenant',$1,'1',$2,'before')`,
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
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',$1,'user','actor',$2,clock_timestamp(),'user','owner')`,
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
			`UPDATE identity_projection SET eligible=true,revision=revision+1,groups='[]',assignments=$1,attributes=$2,expires_at=NULL WHERE id='actor'`,
			[JSON.stringify(assignments), JSON.stringify({ blockedParent: destination })],
		);
		const incarnationId = String(
			(
				await executor.query(`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=$1`, [
					id,
				])
			).rows[0]?.incarnation_id,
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
		return withSerializableRetry(executor, async (tx) => {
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
		await executor.query("UPDATE identity_projection SET expires_at=$1 WHERE id='actor'", [
			new Date(deadline).toISOString(),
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
		await executor.query(`UPDATE ${tables.member} SET expires_at=$1 WHERE resource_id=$2`, [
			new Date(membershipEnd).toISOString(),
			input.resource.id,
		]);
		try {
			anchorWaitUntil = membershipEnd + 5;
			expect(await delegate.check(check)).toEqual({ code: "REFUSED" });
		} finally {
			anchorWaitUntil = 0;
			await executor.query(`UPDATE ${tables.member} SET expires_at=NULL WHERE resource_id=$1`, [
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
			"UPDATE identity_projection SET revision=revision+1, eligible=FALSE WHERE id='owner'",
		);
		try {
			expect(await delegate.check(check)).toEqual({ code: "REFUSED" });
		} finally {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1, eligible=TRUE WHERE id='owner'",
			);
		}
		expect(errors).toEqual([]);
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments=$1 WHERE id='owner'",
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
								await guard.executor.query("UPDATE document SET version='2' WHERE id=$1", [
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
			const { attemptHandle, receipt, status } = await execute({ dispatch });
			expect(
				await createPostgresProtectedWriteReceipts({ receiptRoute: authority.receiptRoute() })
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
				await withSerializableRetry(executor, async (tx) => {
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
						await guard.executor.query("UPDATE document SET version='2' WHERE id=$1", [
							resource.id,
						]);
						await guard.executor.query(
							"INSERT INTO delegated_delegated_outcome_v1 (lookup_key,attempt,tenant_id,actor_type,actor_id,subject_type,subject_id,mode,profile,intent_digest,kind,authority_epoch,recorded_at) VALUES ($1,0,'tenant','user','owner','user','actor','delegated','protected.update',$2,'void','epoch',0)",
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
			(await executor.query("SELECT version FROM document WHERE id=$1", [resource.id])).rows[0]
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
			await executor.query("UPDATE document SET parent_id=$1 WHERE id=$2", [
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
					"INSERT INTO delegated_delegated_outcome_v1 (lookup_key,attempt,tenant_id,actor_type,actor_id,subject_type,subject_id,mode,profile,intent_digest,kind,authority_epoch,recorded_at) VALUES ($1,0,'tenant','user','owner','user','actor','delegated','managed.updates',$2,'void','epoch',0)",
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
				await createPostgresProtectedWriteReceipts({ receiptRoute: batchAuthority.receiptRoute() })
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
			await guard.executor.query("UPDATE document SET version='2' WHERE id=$1", [resource.id]);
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
					await executor.query("DELETE FROM delegated_delegated_outcome_v1 WHERE lookup_key=$1", [
						lookupKey,
					]);
				if (kind === "void")
					await executor.query(
						"UPDATE delegated_delegated_outcome_v1 SET kind='void',receipt=NULL,witness=NULL,effect_deadline=NULL WHERE lookup_key=$1",
						[lookupKey],
					);
				if (kind === "disagree")
					await executor.query(
						"UPDATE delegated_delegated_outcome_v1 SET receipt='{}' WHERE lookup_key=$1",
						[lookupKey],
					);
			},
		};
	});
	test("public delegated flat move rolls back a delegate destination veto", async () => {
		const input = await fixture(),
			dispatch = await delegatedGrant(input, "managed.move");
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1,assignments=$1 WHERE id='owner'",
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
			await executor.query(`SELECT * FROM ${schema}.document WHERE tenant_id='tenant' AND id=$1`, [
				id,
			])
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
				await executor.query(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=$1`, [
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

	test("combined move receipt survives quarantine and attributed/unattributed operator history", async () => {
		const input = await fixture();
		const committed = await authority.forScope(scope).withManagedMove(input);
		const worker = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: "move",
			environmentId: "move",
			operator: { type: "user", id: "operator" },
		});
		const unattributed = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: "move",
			environmentId: "move",
		});
		const eventId = committed.receipt.receiptId;
		const token = await worker.claimForInspection({ eventId, leaseMs: 30000 });
		if (!token) throw new Error("Missing committed move event");
		const before = (
			await executor.query("SELECT payload FROM move_outbox_v1 WHERE event_id=$1", [eventId])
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
			(await executor.query("SELECT payload FROM move_outbox_v1 WHERE event_id=$1", [eventId]))
				.rows,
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
		const delivery = createPostgresProtectedWriteDeliveryWorker({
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
			await executor.query(`SELECT * FROM ${tables.owner} WHERE resource_id=$1`, [
				input.resource.id,
			])
		).rows;
		const memberBefore = (
			await executor.query(`SELECT * FROM ${tables.member} WHERE resource_id=$1`, [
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
				await executor.query(`SELECT * FROM ${tables.owner} WHERE resource_id=$1`, [
					input.resource.id,
				])
			).rows,
		).toEqual(ownerBefore);
		expect(
			(
				await executor.query(`SELECT * FROM ${tables.member} WHERE resource_id=$1`, [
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
				await executor.query("SELECT 1 FROM move_outbox_v1 WHERE receipt_id=$1", [
					committed.receipt.receiptId,
				])
			).rows,
		).toHaveLength(1);
		expect(
			(
				await executor.query(
					`SELECT 1 FROM ${tables.audit} WHERE resource_id=$1 AND action='resource.moved'`,
					[input.resource.id],
				)
			).rows,
		).toHaveLength(1);
		await executor.query(
			`UPDATE identity_projection SET eligible=false,revision=revision+1 WHERE id='actor'`,
		);
		await executor.query(
			`UPDATE ${schema}.folder SET incarnation='recreated',version='3' WHERE id=$1`,
			[input.sourceParent.id],
		);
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
		await executor.query(`UPDATE ${schema}.folder SET enabled=false WHERE id=$1`, [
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
					`INSERT INTO ${schema}.folder(tenant_id,id,version,incarnation,label,enabled,quota,expires_at) VALUES('foreign','not-in-this-tenant','1',$1,'foreign',true,1,NULL)`,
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
					await tx.query(`SELECT parent_id FROM ${schema}.document WHERE id=$1`, [
						input.resource.id,
					])
				).rows[0];
				if (row?.parent_id === input.destinationParent.id) {
					sawMoved = true;
					if (kind === "parent")
						await tx.query(`UPDATE ${schema}.folder SET version='changed' WHERE id=$1`, [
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
	test("managed move seals original parent, membership and identity expiries after reparenting", async () => {
		for (const kind of ["parent", "identity", "membership"]) {
			const input = await fixture();
			const deadline = Date.now() + 400,
				expiry = new Date(deadline).toISOString();
			if (kind === "parent")
				await executor.query(`UPDATE ${schema}.folder SET expires_at=$1 WHERE id=$2`, [
					expiry,
					input.sourceParent.id,
				]);
			else if (kind === "identity")
				await executor.query("UPDATE identity_projection SET expires_at=$1 WHERE id='actor'", [
					expiry,
				]);
			else
				await executor.query(`UPDATE ${tables.member} SET expires_at=$1 WHERE resource_id=$2`, [
					expiry,
					input.resource.id,
				]);
			let sawMoved = false;
			fenceHook = async (tx) => {
				if (
					(
						await tx.query(`SELECT parent_id FROM ${schema}.document WHERE id=$1`, [
							input.resource.id,
						])
					).rows[0]?.parent_id === input.destinationParent.id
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
		}
	});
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
			"UPDATE identity_projection SET assignments=$1,revision=revision+1 WHERE id='actor'",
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
				"UPDATE identity_projection SET assignments=$1,groups=$2,revision=revision+1 WHERE id='actor'",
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
						(
							await tx.query(`SELECT parent_id FROM ${schema}.document WHERE id=$1`, [
								input.resource.id,
							])
						).rows[0]?.parent_id === input.destinationParent.id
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
		await executor.query(`UPDATE ${schema}.folder SET quota=$1,label=NULL WHERE id=$2`, [
			"9007199254740991",
			safe.sourceParent.id,
		]);
		expect((await authority.forScope(scope).withManagedMove(safe)).status).toBe("committed");
		const overflow = await fixture();
		await executor.query(`UPDATE ${schema}.folder SET quota=$1 WHERE id=$2`, [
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
					`SELECT 1 FROM ${tables.audit} WHERE resource_id=$1 AND action='resource.moved'`,
					[input.resource.id],
				)
			).rows,
		).toHaveLength(1);
	});
	test("managed move rejects parent views and schema drift but recovers committed history", async () => {
		const done = await fixture();
		const receipt = (await authority.forScope(scope).withManagedMove(done)).receipt;
		await executor.query(`CREATE VIEW folder_view AS SELECT * FROM ${schema}.folder`);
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
		await executor.query(`ALTER TABLE ${schema}.folder ADD COLUMN schema_drift TEXT`);
		try {
			const fresh = await fixture();
			await expect(authority.forScope(scope).withManagedMove(fresh)).rejects.toThrow("projection");
			expect(await authority.forScope(scope).withManagedMove(done)).toEqual({
				status: "replayed",
				receipt,
			});
			await rollbackEvidence(fresh);
		} finally {
			await executor.query(`ALTER TABLE ${schema}.folder DROP COLUMN schema_drift`);
		}
	});
	test("managed move holds parent row and schema locks through final authorization", async () => {
		const input = await fixture();
		const other = await pool.connect();
		let checked = false;
		await other.query("SET lock_timeout='50ms'");
		fenceHook = async (tx) => {
			if (
				!checked &&
				(
					await tx.query(`SELECT parent_id FROM ${schema}.document WHERE id=$1`, [
						input.resource.id,
					])
				).rows[0]?.parent_id === input.destinationParent.id
			) {
				checked = true;
				for (const sql of [
					`UPDATE ${schema}.folder SET enabled=false WHERE id=$1`,
					`UPDATE ${schema}.folder SET incarnation='replacement' WHERE id=$1`,
				])
					await expect(other.query(sql, [input.destinationParent.id])).rejects.toMatchObject({
						code: "55P03",
					});
				await expect(
					other.query(`ALTER TABLE ${schema}.folder ADD COLUMN racing_column TEXT`),
				).rejects.toMatchObject({ code: "55P03" });
			}
		};
		try {
			expect((await authority.forScope(scope).withManagedMove(input)).status).toBe("committed");
			expect(checked).toBe(true);
		} finally {
			fenceHook = undefined;
			await other.query("RESET lock_timeout");
			other.release();
		}
	});
	test("managed move rejects parent RLS and inheritance before movement", async () => {
		const input = await fixture();
		await executor.query(`ALTER TABLE ${schema}.folder ENABLE ROW LEVEL SECURITY`);
		try {
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toThrow(
				"ordinary permanent",
			);
			await rollbackEvidence(input);
		} finally {
			await executor.query(`ALTER TABLE ${schema}.folder DISABLE ROW LEVEL SECURITY`);
		}
		await executor.query(`CREATE TABLE ${schema}.inherited_folder() INHERITS (${schema}.folder)`);
		try {
			await expect(authority.forScope(scope).withManagedMove(input)).rejects.toThrow(
				"ordinary permanent",
			);
			await rollbackEvidence(input);
		} finally {
			await executor.query(`DROP TABLE ${schema}.inherited_folder`);
		}
	});
	test("PostgreSQL rejects embedded NUL authority text at storage boundary", async () => {
		const input = await fixture();
		for (const column of ["label", "version", "incarnation"])
			await expect(
				executor.query(`UPDATE ${schema}.folder SET ${column}=$1 WHERE id=$2`, [
					"prefix\u0000suffix",
					input.destinationParent.id,
				]),
			).rejects.toMatchObject({ code: "22021" });
		await expect(
			executor.query(`UPDATE ${schema}.document SET title=$1 WHERE id=$2`, [
				"before\u0000deny",
				input.resource.id,
			]),
		).rejects.toMatchObject({ code: "22021" });
		await rollbackEvidence(input);
		expect((await authority.forScope(scope).withManagedMove(input)).status).toBe("committed");
	});
});
