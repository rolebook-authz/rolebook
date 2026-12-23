/**
 * Agent runs on a real PostgreSQL server: the complete lifecycle, the races between owner and agent
 * on separate connections, and the application binding recipe of the public guide.
 *
 * Races meet at explicit statement barriers. A test that needs one side to wait for the other proves
 * it with `pg_blocking_pids()` on those two backends, never with a fixed delay.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { createSharingClient } from "@rolebook/client";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import { createDelegatedDispatch, createSharingHandler } from "@rolebook/server";
import {
	createDelegatedAttemptSealer,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type RestoreEpochAuthority,
	type TenantContext,
} from "@rolebook/sharing";
import {
	AgentRunBindingConflictError,
	createAgentRuns,
	type AgentRunBinding,
	type AgentRunRef,
	type AgentRunsOptions,
	type RunAttemptHandle,
	type RunUpdate,
	type TaskMandate,
	type VerifiedRun,
} from "@rolebook/sharing/agent-runs";
import * as delegationRuntime from "@rolebook/sharing/internal/delegation";
import { Pool } from "pg";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteReceipts,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	sharingTables,
	type MutationReceipt,
} from "../src/index.js";
import type { SerializablePostgresTransaction } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

const DELEGATION = "@rolebook/sharing/internal/delegation";
const originalRuntime = { ...delegationRuntime };
const suite = postgresTestUrl ? describe : describe.skip;

/** A gate one side opens and the other awaits. */
function barrier() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

suite("PostgreSQL agent runs", () => {
	const schema = `runs_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema} -c statement_timeout=10000`,
	});
	/** Runs before (or after) the first matching statements, on the connection that issued them. */
	interface Hook {
		readonly at: "before" | "after";
		readonly match: RegExp;
		times: number;
		/** Receives the process ID of the server backend behind that connection. */
		readonly run: (pid: number) => Promise<void>;
	}
	let hooks: Hook[] = [];
	/** Every barrier a test opened, so a failing test never leaves a transaction parked. */
	const barriers: (() => void)[] = [];
	let statements = 0;
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			// Sent by the server when the connection opens; `@types/pg` does not declare it.
			const { processID } = client as unknown as { readonly processID: number };
			const fire = async (at: Hook["at"], sql: string) => {
				const hook = hooks.find((item) => item.at === at && item.times > 0 && item.match.test(sql));
				if (!hook) return;
				hook.times -= 1;
				await hook.run(processID);
			};
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					statements += 1;
					await fire("before", sql);
					const result = await client.query(sql, values);
					await fire("after", sql);
					return result;
				},
				release(error) {
					client.release(error);
				},
			};
		},
	});
	afterEach(() => {
		hooks = [];
		for (const open of barriers.splice(0)) open();
		appClock = Date.now;
		errors.length = 0;
	});
	/** Holds the first connection to issue a matching statement until `release()`. */
	const holdAt = (at: Hook["at"], match: RegExp) => {
		const reached = Promise.withResolvers<number>();
		const released = barrier();
		barriers.push(released.open);
		hooks.push({
			at,
			match,
			times: 1,
			run: async (pid) => {
				reached.resolve(pid);
				await released.opened;
			},
		});
		return { reached: reached.promise, release: released.open };
	};
	/** Makes two connections reach a matching statement before either proceeds. */
	const meetAt = (match: RegExp) => {
		const both = barrier();
		barriers.push(both.open);
		let arrived = 0;
		hooks.push({
			at: "before",
			match,
			times: 2,
			run: async () => {
				arrived += 1;
				if (arrived === 2) both.open();
				await both.opened;
			},
		});
	};
	const failAt = (at: Hook["at"], match: RegExp) =>
		hooks.push({
			at,
			match,
			times: 1,
			run: async () => {
				throw new Error("injected connection failure");
			},
		});
	/** The backend that issues the next matching statement. It is not held. */
	const backendAt = (match: RegExp) => {
		const reached = Promise.withResolvers<number>();
		hooks.push({ at: "before", match, times: 1, run: async (pid) => reached.resolve(pid) });
		return reached.promise;
	};
	/** Resolves once `waiter` waits for a lock that the backend `holder` itself holds. */
	const blockedBy = async (waiter: Promise<number>, holder: number) => {
		const deadline = Date.now() + 8000;
		const pid = await Promise.race([
			waiter,
			Bun.sleep(8000).then(() => Promise.reject(new Error("The contender never arrived"))),
		]);
		expect(pid).not.toBe(holder);
		let blockers: number[] = [];
		while (Date.now() < deadline) {
			const { rows } = await pool.query("SELECT pg_blocking_pids($1) AS pids", [pid]);
			blockers = rows[0].pids;
			if (blockers.includes(holder)) return;
			await Bun.sleep(5);
		}
		throw new Error(`Backend ${pid} waits for [${blockers}], not for ${holder}`);
	};

	const alice = { type: "user", id: "alice" } as const;
	const bob = { type: "user", id: "bob" } as const;
	const agent = { type: "agent", id: "writer" } as const;
	const owner: TenantContext = { tenantId: "tenant", actor: alice };
	const agentContext: TenantContext = { tenantId: "tenant", actor: agent };
	const AUDIENCE = "documents-api";
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const descriptor = {
		delegation: { tablePrefix: "dg", schema },
		resourceType: "document",
		table: [schema, "document"] as const,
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
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createPostgresPolicyFence({ schema }),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const delegation = adapter.delegation as NonNullable<typeof adapter.delegation>;
	const tables = sharingTables(descriptor);
	const managed = {
		target: {
			schema,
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
			schema,
			table: "folder",
			tenantColumn: "tenant_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
			userColumns: ["tenant_id", "id", "version", "incarnation"],
			fields: [],
		},
		sourceAction: "read",
		destinationAction: "read",
	};
	const policy = definePolicy({
		version: "agent-runs-v1",
		resources: {
			folder: { actions: ["read"] },
			document: { parent: "folder", actions: ["read", "edit"] },
		},
		roles: {
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
			editor: { scope: "document", rules: [{ effect: "allow", permission: "document:edit" }] },
			blocked: {
				scope: "document",
				rules: [
					{ effect: "deny", permission: "document:read" },
					{ effect: "deny", permission: "document:edit" },
				],
			},
		},
	});
	const service = createDelegationGrantService({
		model: createDelegationGrantModel({
			delegableOperations: [
				{ profile: "check", permission: "document:read" },
				{ profile: "managed.update", permission: "document:edit" },
			],
		}),
		registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
		receivingAudience: AUDIENCE,
	});
	let epoch = { name: "epoch-1", sequence: "1" };
	const source: RestoreEpochAuthority = {
		async admitLease({ authority }) {
			return {
				authority,
				epochSequence: epoch.sequence,
				generation: "1",
				restoreEpoch: epoch.name,
				observedAtMs: 0,
				expiresAtMs: LEASE_END,
			};
		},
	};
	/** The application clock, which decides whether an admitted lease still holds. */
	let appClock = Date.now;
	const LEASE_END = 253402300799999;
	const delegatedAttempts = {
		source,
		key: generateListingCursorKey(),
		application: "tests",
		authoritySet: "sharing",
		now: () => appClock(),
	};
	const resolveAnchor = async (
		tx: SerializablePostgresTransaction,
		tenantId: string,
		ref: ResourceRef,
	) => {
		const { rows } = await tx.query(
			ref.type === "folder"
				? "SELECT incarnation AS incarnation_id FROM folder WHERE tenant_id=$1 AND id=$2"
				: `SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id=$1 AND resource_id=$2`,
			[tenantId, ref.id],
		);
		const incarnationId = rows[0]?.incarnation_id;
		return incarnationId === undefined ? undefined : { incarnationId: String(incarnationId) };
	};
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	const makeAuthority = (
		over: Partial<Parameters<typeof createPostgresProtectedWriteAdapter>[0]> = {},
	) =>
		createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "epoch-1",
			journalPrefix: "doc",
			managed,
			delegatedAttempts,
			delegatedWriteAuthority: { service, resolveAnchor },
			...over,
		});
	let protectedWrites: ReturnType<typeof makeAuthority>;
	const errors: unknown[] = [];
	type Options = AgentRunsOptions<SerializablePostgresTransaction, VerifiedRun, MutationReceipt>;
	const makeRuns = (over: Partial<Options> = {}) =>
		createAgentRuns<SerializablePostgresTransaction, VerifiedRun, MutationReceipt>({
			authority: protectedWrites.agentRunAuthority(),
			verifyRun: (run) => run,
			maxRunTtlMs: 600_000,
			onInternalError: (error) => errors.push(error),
			...over,
		});
	let runs: ReturnType<typeof makeRuns>;

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		for (const sql of [
			"CREATE TABLE folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
			"INSERT INTO folder VALUES ('tenant','home','1','inc-home'),('tenant','archive','1','inc-archive'),('tenant-2','home','1','inc-home')",
			"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL DEFAULT 'home',title TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
			"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
			"INSERT INTO identity_projection VALUES ('tenant','user','alice',true,1,'[]','[]','{}',NULL),('tenant','user','bob',true,1,'[]','[]','{}',NULL),('tenant','agent','writer',true,1,'[]','[]','{}',NULL),('tenant','agent','other',true,1,'[]','[]','{}',NULL),('tenant-2','user','alice',true,1,'[]','[]','{}',NULL),('tenant-2','agent','writer',true,1,'[]','[]','{}',NULL)",
			...createResourceSharingMigrations(descriptor).map((migration) => migration.sql),
			...createPolicyStoreMigrations().map((migration) => migration.sql),
			JOB_SCHEMA,
		])
			await executor.query(sql);
		await applyPostgresMigrations(executor, createProtectedWriteMigrations({ tablePrefix: "doc" }));
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { editor: "editor", blocked: "blocked" },
						actions: { read: "document:read", edit: "document:edit" },
						management: {
							members: "document:edit",
							invitations: "document:edit",
							ownership: "document:edit",
						},
					},
				},
			}),
			policyStore: createPostgresPolicyStore({ executor, schema }),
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
		protectedWrites = makeAuthority();
		runs = makeRuns();
	}, 120_000);
	afterAll(async () => {
		mock.module(DELEGATION, () => originalRuntime);
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	/**
	 * Every row of each durable table, whatever it refers to. Nothing is joined, so an orphaned
	 * issuance record, a stray void or a row of another resource shows up too.
	 */
	const TALLY = `SELECT
		(SELECT COUNT(*)::int FROM ${delegation.tables.grant}) AS grants,
		(SELECT COUNT(*)::int FROM ${delegation.tables.writeIdempotency}) AS issues,
		(SELECT COUNT(*)::int FROM ${delegation.tables.outcome} WHERE kind='receipt') AS outcomes,
		(SELECT COUNT(*)::int FROM ${delegation.tables.outcome} WHERE kind='void') AS voids,
		(SELECT COUNT(*)::int FROM doc_receipt_v1) AS receipts,
		(SELECT COUNT(*)::int FROM ${delegation.tables.decisionEvent}) AS decisions`;
	const TALLIED = ["grants", "issues", "outcomes", "voids", "receipts", "decisions"] as const;
	type Tally = Record<(typeof TALLIED)[number], number>;
	const tally = async (): Promise<Tally> => one(TALLY);
	/** The complete `counts()` of a document with one started run and no other effect. */
	const state = (over: Partial<Tally> & { version?: string; title?: string } = {}) => {
		const { version = "1", title = "before", ...counts } = over;
		return {
			grants: 1,
			issues: 1,
			outcomes: 0,
			voids: 0,
			receipts: 0,
			decisions: 0,
			...counts,
			document: { version, title },
		};
	};
	/** One committed edit: its outcome, receipt, decision and document change. */
	const EDITED = { outcomes: 1, receipts: 1, decisions: 1, version: "2", title: "edit 1" };
	const one = async (sql: string, values: string[] = []) => (await pool.query(sql, values)).rows[0];
	async function document({ tenantId = "tenant", parentId = "home" } = {}) {
		const id = crypto.randomUUID();
		await pool.query(
			"INSERT INTO document(tenant_id,id,version,parent_id,title) VALUES ($1,$2,'1',$3,'before')",
			[tenantId, id, parentId],
		);
		await adapter.initializeResource({
			tenantId,
			resourceId: id,
			actor: alice,
			owner: alice,
			occurredAt: new Date(),
		});
		const { incarnation_id } = await one(
			`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=$1`,
			[id],
		);
		const resource = { type: "document", id };
		const incarnationId = String(incarnation_id);
		const mandate = (over: Partial<TaskMandate> = {}): TaskMandate => ({
			agent,
			anchor: { resource, incarnationId, appliesTo: "self" },
			operations: [
				{ profile: "check", permission: "document:read", fields: { resourceWide: true } },
				{
					profile: "managed.update",
					permission: "document:edit",
					fields: { resourceWide: false, exact: ["title"] },
				},
			],
			expiresAt: Date.now() + 300_000,
			idempotencyKey: `job-${id}`,
			...over,
		});
		const update = (from = 1, title = `edit ${from}`): RunUpdate => ({
			resource,
			action: "edit",
			incarnationId,
			expectedVersion: String(from),
			postVersion: String(from + 1),
			patch: { title },
		});
		const before = await tally();
		/** The rows each durable table gained since this document was created, and its own row. */
		const counts = async () => {
			const now = await tally();
			const gained = Object.fromEntries(TALLIED.map((key) => [key, now[key] - before[key]]));
			return {
				...(gained as Tally),
				document: await one("SELECT version, title FROM document WHERE id=$1", [id]),
			};
		};
		return { id, resource, incarnationId, mandate, update, counts };
	}
	type Doc = Awaited<ReturnType<typeof document>>;
	const start = async (doc: Doc, over: Partial<TaskMandate> = {}) => {
		const result = await runs.start(owner, doc.mandate(over));
		if (!result.ok) throw new Error(result.code);
		return result.run;
	};
	const bind = async (doc: Doc, over: Partial<TaskMandate> = {}) => {
		const run = await start(doc, over);
		const bound = await runs.bind({ ...run, agent: over.agent ?? agent });
		if (!bound.ok) throw new Error(bound.code);
		return { ref: run, run: bound.run };
	};
	const OUTCOME_INSERT = new RegExp(`INSERT INTO .*${delegation.tables.outcome}`, "s");
	const RECEIPT_INSERT = new RegExp(`INSERT INTO .*${delegation.tables.writeIdempotency}`, "s");
	const GRANT_SHARE_LOCK = new RegExp(`${delegation.tables.grant}.*FOR SHARE`, "s");
	const GRANT_UPDATE_LOCK = new RegExp(`${delegation.tables.grant}.*FOR UPDATE`, "s");
	const IDENTITY_LOCK = /identity_projection.*FOR (SHARE|UPDATE|KEY SHARE)/s;
	const STOPPED = { ok: true, code: "APPLIED" } as const;
	const revoked = async (run: AgentRunRef) =>
		(await one(`SELECT revoked_at FROM ${delegation.tables.grant} WHERE id=$1`, [run.runId]))
			.revoked_at !== null;
	/** Gives a subject a member role on one document. */
	const addMember = (doc: Doc, subject: ResourceRef, role: "editor" | "blocked") =>
		pool.query(
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id)
			 SELECT tenant_id,id,$2,$3,$4,now(),'user','alice' FROM document WHERE id=$1`,
			[doc.id, subject.type, subject.id, role],
		);
	const attemptScope = (run: AgentRunRef, invocationId: string) => ({
		tenantId: run.tenantId,
		actor: agent,
		representedSubject: alice,
		audience: run.audience,
		runId: run.runId,
		restoreEpoch: run.restoreEpoch,
		invocationId,
	});
	const DISABLE = /^UPDATE identity_projection/;
	const setEligible = (subject: ResourceRef, eligible: boolean) =>
		executor.query(
			"UPDATE identity_projection SET eligible=$1,revision=revision+1 WHERE tenant_id='tenant' AND subject_type=$2 AND id=$3",
			[eligible, subject.type, subject.id],
		);
	/** One attempt that fails before COMMIT, leaving a handle, one report and nothing durable. */
	const uncertain = async (
		run: Awaited<ReturnType<typeof bind>>["run"],
		invocationId: string,
		update: RunUpdate,
	) => {
		failAt("before", OUTCOME_INSERT);
		const reported = errors.length;
		const failed = await run.update(invocationId, update);
		expect(failed).toEqual({ ok: false, code: "UNAVAILABLE", attemptHandle: expect.any(String) });
		if (!failed.attemptHandle) throw new Error("Missing handle");
		expect(errors.splice(reported)).toMatchObject([{ message: "injected connection failure" }]);
		return failed.attemptHandle;
	};
	/** The real port, recording every server-side token that passes through it. */
	const tokenRecorder = () => {
		const port = protectedWrites.agentRunAuthority();
		const tokens: string[] = [];
		const authority: typeof port = {
			...port,
			sealAttempt(scope, token) {
				tokens.push(token);
				return port.sealAttempt(scope, token);
			},
			openAttempt(scope, handle) {
				const token = port.openAttempt(scope, handle);
				if (token !== undefined) tokens.push(token);
				return token;
			},
		};
		return { tokens, runs: makeRuns({ authority }) };
	};

	test("starts, checks, updates, replays, recovers and stops", async () => {
		const doc = await document();
		const mandate = doc.mandate();
		const first = await runs.start(owner, mandate);
		if (!first.ok) throw new Error(first.code);
		expect(first).toMatchObject({
			code: "APPLIED",
			run: { tenantId: "tenant", audience: AUDIENCE, restoreEpoch: "epoch-1" },
		});
		expect(await runs.start(owner, mandate)).toEqual({ ...first, code: "ALREADY_APPLIED" });
		expect(await runs.start(owner, { ...mandate, agent: { type: "agent", id: "other" } })).toEqual({
			ok: false,
			code: "CONFLICT",
		});
		expect(await runs.bind({ ...first.run, agent: { type: "agent", id: "other" } })).toEqual({
			ok: false,
			code: "REFUSED",
		});
		const bound = await runs.bind({ ...first.run, agent });
		if (!bound.ok) throw new Error(bound.code);
		const { run } = bound;
		const read = { resource: doc.resource, permission: "document:read" };
		expect(await run.check(read)).toEqual({ allowed: true, code: "ALLOWED" });
		expect(await run.check({ ...read, permission: "document:edit" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(await run.check({ ...read, resource: { type: "document", id: "missing" } })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(await doc.counts()).toEqual(state({ decisions: 3 }));

		const committed = await run.update("turn-1", doc.update());
		if (!committed.ok || !committed.attemptHandle) throw new Error("Missing handle");
		expect(committed.status).toBe("committed");
		const replayed = await run.update("turn-1", doc.update());
		expect(replayed).toMatchObject({ status: "replayed", receipt: committed.receipt });
		expect(await run.update("turn-1", doc.update(1, "changed"))).toMatchObject({
			ok: false,
			code: "CONFLICT",
		});
		expect(await doc.counts()).toEqual(state({ ...EDITED, decisions: 4 }));
		const { attemptHandle } = committed;
		expect(await run.recover("turn-1", doc.update(), attemptHandle)).toEqual({
			status: "receipt",
			receipt: committed.receipt,
		});
		expect(await run.recover("turn-1", doc.update(1, "changed"), attemptHandle)).toEqual({
			status: "conflict",
		});
		expect(await run.recover("turn-2", doc.update(), attemptHandle)).toEqual({
			status: "unavailable",
		});

		// A cached run keeps its history but no authority.
		expect(await runs.stop(owner, first.run)).toEqual(STOPPED);
		expect(await runs.stop(owner, first.run)).toEqual(STOPPED);
		expect(await run.check(read)).toEqual({ allowed: false, code: "REFUSED" });
		expect(await run.update("turn-2", doc.update(2))).toMatchObject({ ok: false, code: "REFUSED" });
		expect(await run.update("turn-1", doc.update())).toMatchObject({
			status: "replayed",
			receipt: committed.receipt,
		});
		expect(await run.recover("turn-1", doc.update(), attemptHandle)).toMatchObject({
			status: "receipt",
		});
		expect(await doc.counts()).toEqual(state({ ...EDITED, decisions: 5 }));
		expect(errors).toEqual([]);
	}, 60_000);

	test("two runs use one invocation ID independently", async () => {
		const doc = await document();
		const left = await bind(doc);
		const right = await bind(doc, { idempotencyKey: `other-${doc.id}` });
		expect(left.ref.runId).not.toBe(right.ref.runId);
		expect(await left.run.update("turn-1", doc.update(1))).toMatchObject({ status: "committed" });
		expect(await right.run.update("turn-1", doc.update(2))).toMatchObject({ status: "committed" });
		expect(await left.run.update("turn-1", doc.update(1))).toMatchObject({ status: "replayed" });
		const both = { grants: 2, issues: 2, outcomes: 2, receipts: 2, version: "3", title: "edit 2" };
		expect(await doc.counts()).toEqual(state({ ...both, decisions: 2 }));
		// Stopping one run leaves the other's authority alone.
		expect(await runs.stop(owner, left.ref)).toEqual(STOPPED);
		const read = { resource: doc.resource, permission: "document:read" };
		expect(await left.run.check(read)).toEqual({ allowed: false, code: "REFUSED" });
		expect(await left.run.update("turn-2", doc.update(3))).toMatchObject({ code: "REFUSED" });
		expect(await right.run.check(read)).toEqual({ allowed: true, code: "ALLOWED" });
		expect(await right.run.update("turn-2", doc.update(3))).toMatchObject({ status: "committed" });
	}, 60_000);

	test("a run cannot settle another run's attempt under the same invocation ID", async () => {
		const doc = await document();
		const left = await bind(doc);
		const right = await bind(doc, { idempotencyKey: `other-${doc.id}` });
		const handle = await uncertain(left.run, "turn-1", doc.update());
		expect(await right.run.recover("turn-1", doc.update(), handle)).toEqual({
			status: "unavailable",
		});
		expect(await doc.counts()).toEqual(state({ grants: 2, issues: 2 }));
		expect(await left.run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
		expect(await doc.counts()).toEqual(state({ ...EDITED, grants: 2, issues: 2 }));
	}, 60_000);

	test("a lost start acknowledgement is replayed as the run that committed", async () => {
		const doc = await document();
		const mandate = doc.mandate();
		failAt("after", /^COMMIT$/);
		expect(await runs.start(owner, mandate)).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(errors.splice(0)).toHaveLength(1);
		expect(await doc.counts()).toEqual(state());
		const replayed = await runs.start(owner, mandate);
		if (!replayed.ok) throw new Error(replayed.code);
		expect(replayed.code).toBe("ALREADY_APPLIED");
		expect(await revoked(replayed.run)).toBe(false);
		expect(await doc.counts()).toEqual(state());
		expect(errors).toEqual([]);
	}, 60_000);

	test("one key names one mandate: any changed part conflicts and stores nothing", async () => {
		const doc = await document();
		const other = await document();
		const mandate = doc.mandate();
		await start(doc, mandate);
		const [check] = mandate.operations;
		if (!check) throw new Error("Missing operation");
		for (const changed of [
			{ ...mandate, agent: { type: "agent", id: "other" } },
			{ ...mandate, anchor: other.mandate().anchor },
			{ ...mandate, anchor: { ...mandate.anchor, appliesTo: "descendants" as const } },
			{ ...mandate, operations: [check] },
			{ ...mandate, expiresAt: mandate.expiresAt - 1 },
		])
			expect(await runs.start(owner, changed)).toEqual({ ok: false, code: "CONFLICT" });
		expect(await doc.counts()).toEqual(state());
	}, 60_000);

	test("a rule that denies the agent refuses its check and its update", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		await addMember(doc, agent, "blocked");
		expect(await run.check({ resource: doc.resource, permission: "document:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		const denied = await run.update("turn-1", doc.update());
		expect(denied).toMatchObject({ ok: false, code: "REFUSED" });
		// The check records its refusal. The aborted update leaves nothing.
		expect(await doc.counts()).toEqual(state({ decisions: 1 }));
		if (!denied.attemptHandle) throw new Error("Missing handle");
		expect(await run.recover("turn-1", doc.update(), denied.attemptHandle)).toEqual({
			status: "void",
		});
		expect(await doc.counts()).toEqual(state({ decisions: 1, voids: 1 }));
	}, 60_000);

	test("an owner who loses the document leaves the run without authority", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		await pool.query(`UPDATE ${tables.owner} SET subject_id=$1 WHERE resource_id=$2`, [
			bob.id,
			doc.id,
		]);
		expect(await run.check({ resource: doc.resource, permission: "document:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(await run.update("turn-1", doc.update())).toMatchObject({ ok: false, code: "REFUSED" });
		expect(await doc.counts()).toEqual(state({ decisions: 1 }));
	}, 60_000);

	test("a stale version is settled as void and repeated under a new invocation ID", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
		const stale = { ...doc.update(1, "late"), postVersion: "3" };
		const lost = await run.update("turn-2", stale);
		expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		if (!lost.attemptHandle) throw new Error("Missing handle");
		expect(await doc.counts()).toEqual(state(EDITED));
		expect(await run.recover("turn-2", stale, lost.attemptHandle)).toEqual({ status: "void" });
		const current = doc.update(2, "late");
		expect(await run.update("turn-2", current)).toMatchObject({ ok: false });
		expect(await run.update("turn-3", current)).toMatchObject({ status: "committed" });
		const twice = { outcomes: 2, receipts: 2, decisions: 2, version: "3", title: "late" };
		expect(await doc.counts()).toEqual(state({ ...twice, voids: 1 }));
	}, 60_000);

	test("missing ancestor evidence is reported, and only for a document that exists", async () => {
		const doc = await document();
		const run = await start(doc);
		const outage = makeRuns({
			authority: makeAuthority({
				delegatedWriteAuthority: {
					service,
					resolveAnchor: async (tx, tenantId, ref) =>
						ref.type === "folder" ? undefined : resolveAnchor(tx, tenantId, ref),
				},
			}).agentRunAuthority(),
		});
		const bound = await outage.bind({ ...run, agent });
		if (!bound.ok) throw new Error(bound.code);
		const read = { resource: doc.resource, permission: "document:read" };
		// The loader fails before the grant is read, so there is a report and no decision event.
		expect(await bound.run.check(read)).toEqual({ allowed: false, code: "UNAVAILABLE" });
		expect(errors.splice(0)).toHaveLength(1);
		expect(await doc.counts()).toEqual(state());
		expect(
			await bound.run.check({ ...read, resource: { type: "document", id: "missing" } }),
		).toEqual({ allowed: false, code: "REFUSED" });
		expect(errors).toEqual([]);
		expect(await doc.counts()).toEqual(state({ decisions: 1 }));
	}, 60_000);

	test("malformed adapter input is invalid without any statement", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		statements = 0;
		for (const input of [
			{ ...doc.update(), patch: { owner: "mallory" } },
			{ ...doc.update(), patch: { title: 1 } },
			{ ...doc.update(), patch: {} },
			{ ...doc.update(), postVersion: "1" },
			{ ...doc.update(), idempotencyKey: "mine" },
		])
			expect(await run.update("turn-1", input as RunUpdate)).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
		expect(statements).toBe(0);
		expect(errors).toEqual([]);
	});

	test("a lost COMMIT acknowledgement recovers the committed receipt", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		hooks.push({
			at: "after",
			match: OUTCOME_INSERT,
			times: 1,
			run: async () => {
				failAt("after", /^COMMIT$/);
			},
		});
		const lost = await run.update("turn-1", doc.update());
		expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		if (!lost.attemptHandle) throw new Error("Missing handle");
		expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toMatchObject({
			status: "receipt",
		});
		expect(await doc.counts()).toEqual(state(EDITED));
		expect(errors.splice(0)).toMatchObject([{ name: "PostgresCommitOutcomeUnknownError" }]);
	}, 60_000);

	test("internal failures are reported once, and expected outcomes and secrets never", async () => {
		const doc = await document();
		const ref = await start(doc);
		const recorder = tokenRecorder();
		const bound = await recorder.runs.bind({ ...ref, agent });
		if (!bound.ok) throw new Error(bound.code);
		const { run } = bound;
		hooks.push({
			at: "after",
			match: OUTCOME_INSERT,
			times: 1,
			run: async () => {
				failAt("after", /^COMMIT$/);
			},
		});
		const lost = await run.update("turn-1", doc.update());
		expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		if (!lost.attemptHandle) throw new Error("Missing handle");
		expect(errors).toMatchObject([{ name: "PostgresCommitOutcomeUnknownError" }]);
		// The database fails while the outcome is being read.
		failAt("before", new RegExp(`SELECT .*${delegation.tables.outcome}`, "s"));
		expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
			status: "unavailable",
		});
		expect(errors).toHaveLength(2);
		expect(errors[1]).toMatchObject({ message: "injected connection failure" });
		expect(recorder.tokens.length).toBeGreaterThanOrEqual(2);
		const disclosed = inspect(errors.splice(0), {
			depth: null,
			maxStringLength: null,
			showHidden: true,
		});
		for (const secret of [lost.attemptHandle, ...recorder.tokens])
			expect(disclosed.includes(secret)).toBe(false);

		// Expected outcomes are answers, not faults.
		expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toMatchObject({
			status: "receipt",
		});
		expect(await run.update("turn-1", doc.update(1, "changed"))).toMatchObject({
			code: "CONFLICT",
		});
		const absent = await uncertain(run, "turn-2", doc.update(2));
		expect(await run.recover("turn-2", doc.update(2), absent)).toEqual({ status: "void" });
		expect(await run.update("turn-2", doc.update(2))).toMatchObject({ code: "OUTCOME_VOID" });
		expect(await runs.stop(owner, ref)).toEqual(STOPPED);
		expect(await run.update("turn-3", doc.update(2))).toMatchObject({ code: "REFUSED" });
		expect(errors).toEqual([]);

		// A direct caller's throwing or rejecting reporter receives failures without altering results.
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			for (const [invocationId, makeReporter] of [
				[
					"turn-direct-sync",
					(record: () => void) => () => {
						record();
						throw new Error("logger offline");
					},
				],
				[
					"turn-direct-async",
					(record: () => void) => async () => {
						record();
						throw new Error("async logger offline");
					},
				],
			] as const) {
				let directCalls = 0;
				const directWriter = protectedWrites.agentRunAuthority().writer(
					attemptScope(ref, invocationId),
					makeReporter(() => {
						directCalls += 1;
					}),
				);
				failAt("before", /^BEGIN/);
				const directError = await directWriter
					.withManagedUpdate(doc.update(2))
					.catch((error: unknown) => error);
				const directHandle = (
					directError as {
						attemptHandle?: Parameters<typeof directWriter.resolveOutcomeForIntent>[0];
					}
				).attemptHandle;
				expect(directError).toMatchObject({ name: "DelegatedWriteError", code: "UNAVAILABLE" });
				if (typeof directHandle !== "string") throw new Error("Missing direct handle");
				expect(directCalls).toBe(1);
				failAt("before", new RegExp(`SELECT .*${delegation.tables.outcome}`, "s"));
				expect(await directWriter.resolveOutcomeForIntent(directHandle, doc.update(2))).toEqual({
					status: "unavailable",
				});
				expect(directCalls).toBe(2);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(unhandled).toEqual([]);
			expect(errors).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	}, 60_000);

	test("a changed retry can commit after the first attempt rolled back, and then settles the ID", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		const first = doc.update(1, "first");
		const second = doc.update(1, "second");
		const handle = await uncertain(run, "turn-1", first);
		expect(await doc.counts()).toEqual(state());
		expect(await run.update("turn-1", second)).toMatchObject({ ok: true, status: "committed" });
		expect(await run.recover("turn-1", first, handle)).toEqual({ status: "conflict" });
		expect(await run.update("turn-1", first)).toMatchObject({ ok: false, code: "CONFLICT" });
		expect(await run.update("turn-1", second)).toMatchObject({ status: "replayed" });
		expect(await doc.counts()).toEqual(state({ ...EDITED, title: "second" }));
		expect(errors).toEqual([]);
	}, 60_000);

	test("a gate for another tenant starts, binds and checks nothing", async () => {
		const doc = await document();
		const { ref } = await bind(doc);
		const port = protectedWrites.agentRunAuthority();
		let tenant = "tenant";
		const miswired = makeRuns({
			authority: { ...port, admitRestoreEpoch: () => port.admitRestoreEpoch(tenant) },
		});
		const bound = await miswired.bind({ ...ref, agent });
		if (!bound.ok) throw new Error(bound.code);
		tenant = "tenant-2";
		statements = 0;
		for (const call of [
			() => miswired.start(owner, doc.mandate({ idempotencyKey: `other-${doc.id}` })),
			() => miswired.bind({ ...ref, agent }),
			() => bound.run.check({ resource: doc.resource, permission: "document:read" }),
		]) {
			expect(await call()).toMatchObject({ code: "UNAVAILABLE" });
			expect(errors.splice(0)).toMatchObject([
				{ message: "Restore epoch gate does not belong to this tenant" },
			]);
		}
		expect(statements).toBe(0);
		expect(await doc.counts()).toEqual(state());
	}, 60_000);

	test("a permission of another resource type is refused without a statement", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		statements = 0;
		expect(await run.check({ resource: doc.resource, permission: "folder:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(statements).toBe(0);
		expect(await doc.counts()).toEqual(state());
		expect(errors).toEqual([]);
	}, 60_000);

	test("the same grant ID in another tenant is a different grant", async () => {
		const doc = await document();
		const foreign = await document({ tenantId: "tenant-2" });
		const { ref } = await bind(doc);
		const other = await start(doc, { idempotencyKey: `other-${doc.id}` });
		const { grant } = delegation.tables;
		await pool.query(
			`INSERT INTO ${grant} SELECT (jsonb_populate_record(g, '{"tenant_id":"tenant-2"}')).*
			 FROM ${grant} g WHERE tenant_id='tenant' AND id=$1`,
			[ref.runId],
		);
		const copies = async () =>
			(
				await pool.query(
					`SELECT tenant_id, revoked_at IS NOT NULL AS revoked FROM ${grant} WHERE id=$1 ORDER BY tenant_id`,
					[ref.runId],
				)
			).rows;
		expect(await copies()).toEqual([
			{ tenant_id: "tenant", revoked: false },
			{ tenant_id: "tenant-2", revoked: false },
		]);
		const bound = await runs.bind({ ...ref, agent });
		if (!bound.ok) throw new Error(bound.code);
		const read = { resource: doc.resource, permission: "document:read" };
		expect(await bound.run.check(read)).toEqual({ allowed: true, code: "ALLOWED" });
		expect(await bound.run.check({ ...read, resource: foreign.resource })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(await bound.run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
		// A run that exists only in the first tenant is not found from the second.
		expect(await runs.bind({ ...other, tenantId: "tenant-2", agent })).toEqual({
			ok: false,
			code: "REFUSED",
		});
		expect(await runs.stop(owner, ref)).toEqual(STOPPED);
		expect(await bound.run.check(read)).toEqual({ allowed: false, code: "REFUSED" });
		expect(await copies()).toEqual([
			{ tenant_id: "tenant", revoked: true },
			{ tenant_id: "tenant-2", revoked: false },
		]);
		expect((await foreign.counts()).document).toEqual({ version: "1", title: "before" });
		expect(errors).toEqual([]);
	}, 60_000);

	test("a descendants anchor covers the documents in its folder and no others", async () => {
		const inside = await document();
		const outside = await document({ parentId: "archive" });
		const { run } = await bind(inside, {
			anchor: {
				resource: { type: "folder", id: "home" },
				incarnationId: "inc-home",
				appliesTo: "descendants",
			},
		});
		const read = (doc: Doc) => run.check({ resource: doc.resource, permission: "document:read" });
		expect(await read(inside)).toEqual({ allowed: true, code: "ALLOWED" });
		expect(await run.update("turn-1", inside.update())).toMatchObject({ status: "committed" });
		const before = await outside.counts();
		expect(await run.update("turn-2", outside.update())).toMatchObject({
			ok: false,
			code: "REFUSED",
		});
		expect(await outside.counts()).toEqual(before);
		expect(before.document).toEqual({ version: "1", title: "before" });
		expect(await read(outside)).toEqual({ allowed: false, code: "REFUSED" });
		expect(errors).toEqual([]);
	}, 60_000);

	test("a malformed or different original conflicts behind the fences and never voids", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		const handle = await uncertain(run, "turn-1", doc.update());
		for (const original of [
			undefined,
			{ ...doc.update(), extra: 1 },
			{ ...doc.update(), patch: { owner: "mallory" } },
			doc.update(1, "changed"),
		])
			expect(await run.recover("turn-1", original as RunUpdate, handle)).toEqual({
				status: "conflict",
			});
		await setEligible(agent, false);
		try {
			expect(await run.recover("turn-1", undefined as never, handle)).toEqual({
				status: "unknown",
			});
			expect(await run.recover("turn-1", doc.update(), handle)).toEqual({ status: "unknown" });
		} finally {
			await setEligible(agent, true);
		}
		expect(await doc.counts()).toEqual(state());
		// The undisturbed attempt can still commit, and only a matching recovery ends an absent one.
		expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
		const absent = await uncertain(run, "turn-2", doc.update(2));
		expect(await run.recover("turn-2", doc.update(2), absent)).toEqual({ status: "void" });
		expect(await run.recover("turn-2", doc.update(2), absent)).toEqual({ status: "void" });
		expect(await run.update("turn-2", doc.update(2))).toMatchObject({
			ok: false,
			code: "OUTCOME_VOID",
			attemptHandle: expect.any(String),
		});
		expect(await doc.counts()).toEqual(state({ ...EDITED, voids: 1 }));
	}, 60_000);

	test("a replaced document keeps its receipts and refuses its old incarnation", async () => {
		const doc = await document();
		const mandate = doc.mandate();
		const { ref, run } = await bind(doc, mandate);
		expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
		await pool.query(`UPDATE ${tables.owner} SET incarnation_id=$1 WHERE resource_id=$2`, [
			crypto.randomUUID(),
			doc.id,
		]);
		const stale = await run.update("turn-2", doc.update(2));
		expect(stale).toMatchObject({ ok: false, code: "REFUSED" });
		// The check names the live incarnation, so it reaches the stale anchor instead.
		expect(await run.check({ resource: doc.resource, permission: "document:read" })).toEqual({
			allowed: false,
			code: "UNAVAILABLE",
		});
		const { incarnation_id } = await one(
			`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=$1`,
			[doc.id],
		);
		expect(
			await run.update("turn-3", { ...doc.update(2), incarnationId: String(incarnation_id) }),
		).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "replayed" });
		// The original start still names its run, although that run can no longer act.
		expect(await runs.start(owner, mandate)).toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			run: ref,
		});
		expect(await doc.counts()).toEqual(state({ ...EDITED, decisions: 2 }));
	}, 60_000);

	test("an earlier epoch's run cannot bind but can be stopped, and its mandate starts afresh", async () => {
		const doc = await document();
		const mandate = doc.mandate();
		const { ref: old, run: cached } = await bind(doc, mandate);
		const handle = await uncertain(cached, "turn-1", doc.update());
		epoch = { name: "epoch-2", sequence: "2" };
		try {
			// A process still configured for the old epoch.
			expect(await runs.start(owner, mandate)).toEqual({ ok: false, code: "UNAVAILABLE" });
			expect(await runs.bind({ ...old, agent })).toEqual({ ok: false, code: "UNAVAILABLE" });
			// A run bound before the restore answers nothing and voids nothing.
			expect(await cached.check({ resource: doc.resource, permission: "document:read" })).toEqual({
				allowed: false,
				code: "UNAVAILABLE",
			});
			expect(await cached.update("turn-1", doc.update())).toEqual({
				ok: false,
				code: "UNAVAILABLE",
			});
			expect(await cached.recover("turn-1", doc.update(), handle)).toEqual({
				status: "unavailable",
			});
			expect(await doc.counts()).toEqual(state());
			const restored = makeRuns({
				authority: makeAuthority({ authorityEpoch: "epoch-2" }).agentRunAuthority(),
			});
			expect(await restored.bind({ ...old, agent })).toEqual({ ok: false, code: "UNAVAILABLE" });
			const fresh = await restored.start(owner, mandate);
			expect(fresh).toMatchObject({ ok: true, code: "APPLIED", run: { restoreEpoch: "epoch-2" } });
			expect(fresh.ok && fresh.run.runId).not.toBe(old.runId);
			expect(await restored.stop(owner, old)).toEqual(STOPPED);
			expect(await revoked(old)).toBe(true);
			expect(await restored.start(owner, doc.mandate({ expiresAt: Date.now() - 1 }))).toEqual({
				ok: false,
				code: "CONFLICT",
			});
			const expired = await document();
			expect(await restored.start(owner, expired.mandate({ expiresAt: Date.now() - 1 }))).toEqual({
				ok: false,
				code: "REFUSED",
			});
			expect(await expired.counts()).toEqual(state({ grants: 0, issues: 0 }));
			expect(await doc.counts()).toEqual(state({ grants: 2, issues: 2 }));
		} finally {
			epoch = { name: "epoch-1", sequence: "1" };
		}
	}, 60_000);

	describe("storage isolation", () => {
		/** Never derived for any run. */
		const UNUSED = `agrun.v1.${"a".repeat(128)}`;
		const lookup = (idempotencyKey: string) =>
			createPostgresProtectedWriteReceipts({ receiptRoute: protectedWrites.receiptRoute() })
				.forScope(agentContext)
				.lookup({ idempotencyKey });
		/** Some paths throw synchronously and others reject. Both are the same refusal. */
		const rejection = async (call: () => unknown) => {
			try {
				await call();
			} catch (error) {
				return error;
			}
			throw new Error("Expected a rejection");
		};

		test("no generic write, sealer or receipt lookup accepts a run's key", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const committed = await run.update("turn-1", doc.update());
			expect(committed.ok).toBe(true);
			const { idempotency_key: key } = await one(
				"SELECT idempotency_key FROM doc_receipt_v1 WHERE metadata::text LIKE '%' || $1 || '%'",
				[doc.id],
			);
			expect(key).toMatch(/^agrun\.v1\.[0-9a-f]{128}$/);
			const before = await doc.counts();
			const writer = makeAuthority({ managedMove }).forScope(agentContext);
			const delegated = {
				dispatch: {
					mode: "delegated" as const,
					actor: agent,
					representedSubject: alice,
					grantId: ref.runId,
					audience: AUDIENCE,
				},
			};
			const sealer = createDelegatedAttemptSealer({
				...delegatedAttempts,
				authority: {
					application: "tests",
					environment: "test",
					authoritySet: "sharing",
					tenant: "tenant",
				},
			});
			const item = doc.update();
			const calls = (idempotencyKey: string): Record<string, () => unknown> => {
				const { resource, incarnationId } = doc;
				const base = { resource, incarnationId, action: "edit", idempotencyKey };
				const update = { ...item, idempotencyKey };
				const updates = { idempotencyKey, updates: [item] };
				const removal = { ...base, expectedVersion: "2" };
				const move = {
					...removal,
					postVersion: "3",
					sourceParent: { id: "home", incarnationId: "inc-home", version: "1" },
					destinationParent: { id: "archive", incarnationId: "inc-archive", version: "1" },
				};
				const callback = { ...base, postVersion: "3", payload: {} };
				return {
					withManagedUpdate: () => writer.withManagedUpdate(update),
					withManagedUpdates: () => writer.withManagedUpdates(updates),
					withManagedDelete: () => writer.withManagedDelete(removal),
					withManagedMove: () => writer.withManagedMove(move),
					withAuthorizedTransaction: () =>
						writer.withAuthorizedTransaction(callback, async () => ({})),
					"delegated withManagedUpdate": () => writer.withManagedUpdate(update, delegated),
					"delegated withManagedUpdates": () => writer.withManagedUpdates(updates, delegated),
					"delegated withManagedDelete": () => writer.withManagedDelete(removal, delegated),
					"delegated withManagedMove": () => writer.withManagedMove(move, delegated),
					"delegated withAuthorizedTransaction": () =>
						writer.withAuthorizedTransaction(callback, delegated, async () => ({})),
					lookupReceipt: () => writer.lookupReceipt(callback),
					lookupManagedReceipt: () => writer.lookupManagedReceipt(update),
					lookupManagedUpdatesReceipt: () => writer.lookupManagedUpdatesReceipt(updates),
					lookupManagedDeleteReceipt: () => writer.lookupManagedDeleteReceipt(removal),
					lookupManagedMoveReceipt: () => writer.lookupManagedMoveReceipt(move),
					lookup: () => lookup(idempotencyKey),
					issue: () =>
						sealer.issue(
							{
								tenantId: "tenant",
								actor: agent,
								representedSubject: alice,
								profile: "managed.update",
								idempotencyKey,
							},
							item,
						),
				};
			};
			statements = 0;
			const unused = calls(UNUSED);
			for (const [name, call] of Object.entries(calls(key))) {
				const taken = await rejection(call);
				expect([name, taken]).toEqual([name, expect.any(TypeError)]);
				// Whether the key exists makes no difference to the answer.
				expect([name, String(await rejection(unused[name] as () => unknown))]).toEqual([
					name,
					String(taken),
				]);
			}
			expect(statements).toBe(0);
			expect(await doc.counts()).toEqual(before);
		}, 60_000);

		test("the shorter form stays an ordinary application key", async () => {
			const doc = await document();
			await addMember(doc, agent, "editor");
			const idempotencyKey = `agrun.v1.${doc.id.replaceAll("-", "").repeat(2)}`;
			expect(idempotencyKey).toMatch(/^agrun\.v1\.[0-9a-f]{64}$/);
			const writer = protectedWrites.forScope(agentContext);
			const input = { ...doc.update(), idempotencyKey };
			expect(await lookup(idempotencyKey)).toBeUndefined();
			const direct = await writer.withManagedUpdate(input);
			expect(direct.status).toBe("committed");
			expect(await writer.withManagedUpdate(input)).toEqual({ ...direct, status: "replayed" });
			expect(await writer.lookupManagedReceipt(input)).toEqual(direct.receipt);
			expect(await lookup(idempotencyKey)).toEqual(direct.receipt);
		}, 60_000);

		test("no generic recovery opens a run's handle or its inner token", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const committed = await run.update("turn-1", doc.update());
			if (!committed.ok || !committed.attemptHandle) throw new Error("Missing handle");
			const absent = await uncertain(run, "turn-2", doc.update(2));
			const authority = protectedWrites.agentRunAuthority();
			const generic = protectedWrites.forScope(agentContext);
			const { delegated: http } = createSharingClient({
				baseUrl: "http://rolebook.test",
				fetch: (url, init) => handler(new Request(url, init)),
			});
			const handler = createSharingHandler({
				sharing,
				getContext: () => agentContext,
				delegatedDispatch: createDelegatedDispatch(protectedWrites.delegatedDispatchOptions()),
				onInternalError: (error) => {
					errors.push(error);
				},
			});
			const runtime = delegationRuntime.createAgentRunAttemptRuntime({
				...delegatedAttempts,
				environment: "test",
			});
			const attempts: [string, RunUpdate, RunAttemptHandle, string][] = [
				["turn-1", doc.update(), committed.attemptHandle, "receipt"],
				["turn-2", doc.update(2), absent, "void"],
			];
			for (const [invocationId, update, handle, status] of attempts) {
				const scope = attemptScope(ref, invocationId);
				const inner = authority.openAttempt(scope, handle);
				if (!inner) throw new Error("Missing inner token");
				const { idempotencyKey } = runtime.forInvocation(scope);
				const intent = { ...update, idempotencyKey };
				const before = await doc.counts();
				for (const token of [handle as unknown as typeof inner, inner]) {
					expect(await generic.resolveOutcome(token)).toEqual({ status: "unavailable" });
					expect(await generic.resolveOutcomeForIntent(token, intent)).toEqual({
						status: "unavailable",
					});
					expect(await http.resolveOutcome({ attemptHandle: token, intent })).toEqual({
						status: "unavailable",
					});
				}
				expect(await doc.counts()).toEqual(before);
				// The inner token is genuine: the run's own writer does settle the attempt with it.
				expect(await authority.writer(scope).resolveOutcomeForIntent(inner, update)).toMatchObject({
					status,
				});
			}
			expect(errors).toEqual([]);
		}, 60_000);

		test("a direct write cannot take an invocation's slot", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const { idempotencyKey } = delegationRuntime
				.createAgentRunAttemptRuntime({ ...delegatedAttempts, environment: "test" })
				.forInvocation(attemptScope(ref, "turn-1"));
			// The agent's own direct access, which has nothing to do with the run.
			await addMember(doc, agent, "editor");
			const writer = protectedWrites.forScope(agentContext);
			statements = 0;
			expect(
				await rejection(() =>
					writer.withManagedUpdate({ ...doc.update(1, "direct"), idempotencyKey }),
				),
			).toBeInstanceOf(TypeError);
			expect(statements).toBe(0);
			expect(await doc.counts()).toEqual(state());
			expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
			expect(
				await one("SELECT COUNT(*)::int AS n FROM doc_receipt_v1 WHERE idempotency_key=$1", [
					idempotencyKey,
				]),
			).toEqual({ n: 1 });
			expect(await doc.counts()).toEqual(state(EDITED));
			expect(errors).toEqual([]);
		}, 60_000);

		test("an older Sharing peer cannot build the authority", () => {
			// Bun merges a module mock into the loaded exports, so an absent helper is `undefined`.
			mock.module(DELEGATION, () => ({
				...originalRuntime,
				createAgentRunAttemptRuntime: undefined,
			}));
			try {
				expect(() => protectedWrites.agentRunAuthority()).toThrow(
					new TypeError("agentRunAuthority requires @rolebook/sharing >= 2.1.0"),
				);
				expect(protectedWrites.delegatedDispatchOptions().service).toBe(service);
			} finally {
				mock.module(DELEGATION, () => originalRuntime);
			}
			expect(protectedWrites.agentRunAuthority().resourceType).toBe("document");
		});
	});

	test("the authority needs every delegated and managed option", () => {
		const MISSING =
			"Agent runs require a grant store, write authority, attempt sealer and managed writes";
		const { managed: _managed, ...unmanaged } = { managed };
		const without = (key: "managed" | "delegatedAttempts" | "delegatedWriteAuthority") => {
			const options = {
				...unmanaged,
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "epoch-1",
				journalPrefix: "doc",
				...(key !== "managed" && { managed }),
				...(key !== "delegatedAttempts" && { delegatedAttempts }),
				...(key !== "delegatedWriteAuthority" && {
					delegatedWriteAuthority: { service, resolveAnchor },
				}),
			};
			return createPostgresProtectedWriteAdapter(options);
		};
		for (const key of ["managed", "delegatedAttempts", "delegatedWriteAuthority"] as const)
			expect(() => without(key).agentRunAuthority()).toThrow(MISSING);
		// A resource without delegation tables. Attempts already need them, so they are left out too.
		const { delegation: _delegation, ...undelegated } = descriptor;
		const plain = createPostgresSharingAdapter({
			executor,
			resource: undelegated,
			fencePolicy: createPostgresPolicyFence({ schema }),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		expect(plain.delegation).toBeUndefined();
		expect(() => makeAuthority({ adapter: plain })).toThrow(
			"Delegated attempts require a configured delegation store",
		);
		expect(protectedWrites.forScope(agentContext)).not.toHaveProperty("agentRunWriter");
	});

	describe("races", () => {
		test("start and start: one grant, one receipt, one run", async () => {
			const doc = await document();
			const mandate = doc.mandate();
			meetAt(RECEIPT_INSERT);
			const results = await Promise.all([runs.start(owner, mandate), runs.start(owner, mandate)]);
			expect(results.map((result) => result.ok && result.code).sort()).toEqual([
				"ALREADY_APPLIED",
				"APPLIED",
			]);
			expect(new Set(results.map((result) => result.ok && result.run.runId)).size).toBe(1);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("stop commits before the update locks its grant: nothing is written", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const held = holdAt("before", GRANT_SHARE_LOCK);
			const pending = run.update("turn-1", doc.update());
			await held.reached;
			expect(await runs.stop(owner, ref)).toEqual(STOPPED);
			held.release();
			const lost = await pending;
			// The update's snapshot predates the revocation, so locking the grant fails to serialize.
			expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
			expect(await doc.counts()).toEqual(state());
			expect(await run.update("turn-1", doc.update())).toMatchObject({
				ok: false,
				code: "REFUSED",
			});
			if (!lost.attemptHandle) throw new Error("Missing handle");
			expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
				status: "void",
			});
			expect(await run.update("turn-1", doc.update())).toMatchObject({
				ok: false,
				code: "OUTCOME_VOID",
			});
			expect(await doc.counts()).toEqual(state({ voids: 1 }));
		}, 60_000);

		test("stop waits for an update that already locked its grant", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const held = holdAt("before", OUTCOME_INSERT);
			const pending = run.update("turn-1", doc.update());
			const updating = await held.reached;
			const waiting = backendAt(GRANT_UPDATE_LOCK);
			const stopping = runs.stop(owner, ref);
			await blockedBy(waiting, updating);
			held.release();
			const committed = await pending;
			expect(committed).toMatchObject({ ok: true, status: "committed" });
			expect(await stopping).toEqual(STOPPED);
			expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "replayed" });
			expect(await run.update("turn-2", doc.update(2))).toMatchObject({
				ok: false,
				code: "REFUSED",
			});
			expect(await doc.counts()).toEqual(state(EDITED));
		}, 60_000);

		test("disabling the agent before the update's fence: nothing is written", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const held = holdAt("before", IDENTITY_LOCK);
			const pending = run.update("turn-1", doc.update());
			await held.reached;
			await setEligible(agent, false);
			held.release();
			try {
				const lost = await pending;
				expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
				if (!lost.attemptHandle) throw new Error("Missing handle");
				expect(await doc.counts()).toEqual(state());
				expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
					status: "unknown",
				});
				expect(await run.update("turn-1", doc.update())).toMatchObject({
					ok: false,
					code: "REFUSED",
				});
				expect(await doc.counts()).toEqual(state());
				await setEligible(agent, true);
				expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
					status: "void",
				});
				expect(await doc.counts()).toEqual(state({ voids: 1 }));
			} finally {
				await setEligible(agent, true);
			}
		}, 60_000);

		test("disabling the agent waits for an update that already holds its fence", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const held = holdAt("before", GRANT_SHARE_LOCK);
			const pending = run.update("turn-1", doc.update());
			const updating = await held.reached;
			const waiting = backendAt(DISABLE);
			let disabled = false;
			const disabling = setEligible(agent, false).then(() => {
				disabled = true;
			});
			try {
				await blockedBy(waiting, updating);
				expect(disabled).toBe(false);
				held.release();
				const committed = await pending;
				expect(committed).toMatchObject({ ok: true, status: "committed" });
				await disabling;
				expect(await doc.counts()).toEqual(state(EDITED));
				expect(await run.check({ resource: doc.resource, permission: "document:read" })).toEqual({
					allowed: false,
					code: "REFUSED",
				});
				expect(await run.update("turn-2", doc.update(2))).toMatchObject({
					ok: false,
					code: "REFUSED",
				});
				// A committed invocation still replays; recovery needs an eligible agent.
				expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "replayed" });
				if (!committed.attemptHandle) throw new Error("Missing handle");
				expect(await run.recover("turn-1", doc.update(), committed.attemptHandle)).toEqual({
					status: "unknown",
				});
				expect(await doc.counts()).toEqual(state({ ...EDITED, decisions: 2 }));
			} finally {
				held.release();
				await disabling;
				await setEligible(agent, true);
			}
		}, 60_000);

		test("disabling the owner before the update's fence: nothing is written", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const held = holdAt("before", IDENTITY_LOCK);
			const pending = run.update("turn-1", doc.update());
			await held.reached;
			await setEligible(alice, false);
			held.release();
			try {
				const lost = await pending;
				expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
				expect(typeof lost.attemptHandle).toBe("string");
				expect(await run.update("turn-1", doc.update())).toMatchObject({
					ok: false,
					code: "REFUSED",
				});
				expect(await doc.counts()).toEqual(state());
			} finally {
				await setEligible(alice, true);
			}
		}, 60_000);

		test("recover wins against a running update: a terminal void and no effect", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const handle = await uncertain(run, "turn-1", doc.update());
			const held = holdAt("before", OUTCOME_INSERT);
			const pending = run.update("turn-1", doc.update());
			await held.reached;
			expect(await run.recover("turn-1", doc.update(), handle)).toEqual({ status: "void" });
			held.release();
			const lost = await pending;
			expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
			expect(await run.update("turn-1", doc.update())).toMatchObject({
				ok: false,
				code: "OUTCOME_VOID",
			});
			expect(await doc.counts()).toEqual(state({ voids: 1 }));
		}, 60_000);

		test("recover waits for an update that recorded its outcome: the receipt and no void", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const handle = await uncertain(run, "turn-1", doc.update());
			const held = holdAt("after", OUTCOME_INSERT);
			const pending = run.update("turn-1", doc.update());
			const updating = await held.reached;
			const waiting = backendAt(OUTCOME_INSERT);
			const recovering = run.recover("turn-1", doc.update(), handle);
			await blockedBy(waiting, updating);
			held.release();
			const committed = await pending;
			if (!committed.ok) throw new Error(committed.code);
			expect(await recovering).toEqual({ status: "receipt", receipt: committed.receipt });
			expect(await doc.counts()).toEqual(state(EDITED));
		}, 60_000);

		test("cancel commits before the binding: no run starts", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const jobs = makeRuns({ recordBinding });
			const held = holdAt("before", /FROM agent_job\s.*FOR UPDATE/s);
			const pending = jobs.start(owner, doc.mandate({ idempotencyKey: jobId }));
			await held.reached;
			await cancelJob(jobs, jobId);
			held.release();
			expect(await pending).toEqual({ ok: false, code: "CONFLICT" });
			expect(await doc.counts()).toEqual(state({ grants: 0, issues: 0 }));
			expect(await bindingsOf(jobId)).toEqual([]);
			expect(errors).toEqual([]);
		}, 60_000);

		test("cancel waits for a start that bound first, then stops its run", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const jobs = makeRuns({ recordBinding });
			const held = holdAt("after", /INSERT INTO agent_job_binding/);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			const pending = jobs.start(owner, mandate);
			const starting = await held.reached;
			const waiting = backendAt(/^UPDATE agent_job /);
			const cancelling = cancelJob(jobs, jobId);
			await blockedBy(waiting, starting);
			held.release();
			const started = await pending;
			if (!started.ok) throw new Error(started.code);
			await cancelling;
			expect(await revoked(started.run)).toBe(true);
			const bindings = await bindingsOf(jobId);
			expect(bindings).toHaveLength(1);
			// A crashed starter that resumes learns which run it started, stopped as it is, and must
			// look at the job before it publishes a credential.
			expect(await jobs.start(owner, mandate)).toEqual({
				ok: true,
				code: "ALREADY_APPLIED",
				run: started.run,
			});
			expect(await revoked(started.run)).toBe(true);
			expect(await bindingsOf(jobId)).toEqual(bindings);
			expect(await doc.counts()).toEqual(state());
			// A cancelled job that has no run yet never obtains one.
			const unbound = await insertJob(doc);
			await cancelJob(jobs, unbound);
			expect(await jobs.start(owner, doc.mandate({ idempotencyKey: unbound }))).toEqual({
				ok: false,
				code: "CONFLICT",
			});
			expect(await bindingsOf(unbound)).toEqual([]);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);
	});

	/** The application tables and callbacks of the public guide. */
	const JOB_SCHEMA = `
CREATE TABLE agent_job (
  tenant_id    text NOT NULL,
  job_id       text NOT NULL,
  owner_type   text NOT NULL,
  owner_id     text NOT NULL,
  mandate      jsonb NOT NULL,
  cancelled_at timestamptz,
  PRIMARY KEY (tenant_id, job_id)
);
CREATE TABLE agent_job_binding (
  tenant_id     text NOT NULL,
  job_id        text NOT NULL,
  restore_epoch text NOT NULL,
  audience      text NOT NULL,
  run_id        text NOT NULL,
  PRIMARY KEY (tenant_id, job_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES agent_job (tenant_id, job_id),
  CONSTRAINT agent_job_binding_run UNIQUE (tenant_id, run_id)
)`;
	const insertJob = async (doc: Doc) => {
		const jobId = crypto.randomUUID();
		await pool.query(
			"INSERT INTO agent_job(tenant_id,job_id,owner_type,owner_id,mandate) VALUES ('tenant',$1,'user','alice',$2)",
			[jobId, JSON.stringify(doc.mandate({ idempotencyKey: jobId }))],
		);
		return jobId;
	};
	async function recordBinding(
		tx: SerializablePostgresTransaction,
		{ owner, idempotencyKey: jobId, run }: AgentRunBinding,
	) {
		const { tenantId, actor } = owner;
		const job = await tx.query(
			`SELECT cancelled_at FROM agent_job
       WHERE tenant_id = $1 AND job_id = $2 AND owner_type = $3 AND owner_id = $4
       FOR UPDATE`,
			[tenantId, jobId, actor.type, actor.id],
		);
		const [found] = job.rows;
		if (!found) throw new AgentRunBindingConflictError();
		const binding = await tx.query(
			`SELECT run_id, restore_epoch, audience FROM agent_job_binding
       WHERE tenant_id = $1 AND job_id = $2`,
			[tenantId, jobId],
		);
		const [bound] = binding.rows;
		if (bound) {
			if (
				bound.run_id === run.runId &&
				bound.restore_epoch === run.restoreEpoch &&
				bound.audience === run.audience
			)
				return;
			throw new AgentRunBindingConflictError();
		}
		if (found.cancelled_at !== null) throw new AgentRunBindingConflictError();
		try {
			const inserted = await tx.query(
				`INSERT INTO agent_job_binding (tenant_id, job_id, restore_epoch, audience, run_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, job_id) DO NOTHING`,
				[tenantId, jobId, run.restoreEpoch, run.audience, run.runId],
			);
			if (inserted.rowCount !== 1) throw new AgentRunBindingConflictError();
		} catch (error) {
			const { code, constraint } = error as { code?: string; constraint?: string };
			if (code === "23505" && constraint === "agent_job_binding_run")
				throw new AgentRunBindingConflictError();
			throw error;
		}
	}
	/** Runs the recipe and records the SQLSTATE and constraint of every statement that fails. */
	const observed = () => {
		const failures: { code: string | undefined; constraint: string | undefined }[] = [];
		let calls = 0;
		return {
			failures,
			calls: () => calls,
			recordBinding: (tx: SerializablePostgresTransaction, binding: AgentRunBinding) => {
				calls += 1;
				const query: typeof tx.query = (sql, values) =>
					tx.query(sql, values).catch((error: unknown) => {
						const { code, constraint } = error as { code?: string; constraint?: string };
						failures.push({ code, constraint });
						throw error;
					}) as never;
				return recordBinding({ ...tx, query }, binding);
			},
		};
	};
	const bindingsOf = async (jobId: string) =>
		(
			await pool.query(
				"SELECT tenant_id, audience, run_id, restore_epoch FROM agent_job_binding WHERE job_id=$1",
				[jobId],
			)
		).rows;
	/** Commit the cancellation first, then stop the run the job is bound to, whatever its epoch. */
	const cancelJob = async (jobs: ReturnType<typeof makeRuns>, jobId: string) => {
		await executor.query(
			"UPDATE agent_job SET cancelled_at = COALESCE(cancelled_at, now()) WHERE tenant_id='tenant' AND job_id=$1",
			[jobId],
		);
		for (const row of await bindingsOf(jobId))
			expect(
				await jobs.stop(owner, {
					tenantId: row.tenant_id,
					audience: row.audience,
					runId: row.run_id,
					restoreEpoch: row.restore_epoch,
				}),
			).toEqual(STOPPED);
	};

	describe("the binding recipe", () => {
		test("accepts replays and refuses an unknown job", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const jobs = makeRuns({ recordBinding });
			const mandate = doc.mandate({ idempotencyKey: jobId });
			const first = await jobs.start(owner, mandate);
			if (!first.ok) throw new Error(first.code);
			expect(await jobs.start(owner, mandate)).toEqual({ ...first, code: "ALREADY_APPLIED" });
			expect(await bindingsOf(jobId)).toEqual([
				{
					tenant_id: "tenant",
					audience: AUDIENCE,
					run_id: first.run.runId,
					restore_epoch: "epoch-1",
				},
			]);
			// No job row, or another owner's: neither ever obtains a run.
			const stray = await document();
			expect(await jobs.start(owner, stray.mandate())).toEqual({ ok: false, code: "CONFLICT" });
			const foreign = await insertJob(stray);
			await pool.query("UPDATE agent_job SET owner_id='bob' WHERE job_id=$1", [foreign]);
			expect(await jobs.start(owner, stray.mandate({ idempotencyKey: foreign }))).toEqual({
				ok: false,
				code: "CONFLICT",
			});
			expect(await bindingsOf(foreign)).toEqual([]);
			expect(await stray.counts()).toEqual(state({ grants: 0, issues: 0 }));
			expect(errors).toEqual([]);
		}, 60_000);

		test("turns PostgreSQL's unique violation on the run into a conflict", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			// Started without a binding, then claimed by another job.
			const run = await start(doc, mandate);
			const other = await insertJob(doc);
			await pool.query(
				"INSERT INTO agent_job_binding(tenant_id,job_id,restore_epoch,audience,run_id) VALUES ('tenant',$1,$2,$3,$4)",
				[other, run.restoreEpoch, run.audience, run.runId],
			);
			const seen = observed();
			const jobs = makeRuns({ recordBinding: seen.recordBinding });
			expect(await jobs.start(owner, mandate)).toEqual({ ok: false, code: "CONFLICT" });
			expect(seen.failures).toEqual([{ code: "23505", constraint: "agent_job_binding_run" }]);
			expect(seen.calls()).toBe(1);
			// The conflict leaves the earlier grant and the other job's binding alone.
			expect(await bindingsOf(jobId)).toEqual([]);
			expect(await bindingsOf(other)).toHaveLength(1);
			expect(await revoked(run)).toBe(false);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("leaves a serialization failure to the adapter, which runs it again", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const seen = observed();
			const jobs = makeRuns({ recordBinding: seen.recordBinding });
			const held = holdAt("before", /FROM agent_job\s.*FOR UPDATE/s);
			const pending = jobs.start(owner, doc.mandate({ idempotencyKey: jobId }));
			await held.reached;
			// Another writer changes the job after the start took its snapshot.
			await pool.query("UPDATE agent_job SET mandate=mandate WHERE job_id=$1", [jobId]);
			held.release();
			const started = await pending;
			expect(started).toMatchObject({ ok: true, code: "APPLIED" });
			expect(seen.failures).toEqual([{ code: "40001", constraint: undefined }]);
			expect(seen.calls()).toBe(2);
			expect(await bindingsOf(jobId)).toMatchObject([{ run_id: started.ok && started.run.runId }]);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("rolls back with the grant when the lease ends while it runs", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			let recorded: readonly unknown[] = [];
			const jobs = makeRuns({
				recordBinding: async (tx, binding) => {
					await recordBinding(tx, binding);
					recorded = (
						await tx.query("SELECT run_id FROM agent_job_binding WHERE job_id=$1", [jobId])
					).rows;
					appClock = () => LEASE_END;
				},
			});
			expect(await jobs.start(owner, mandate)).toEqual({ ok: false, code: "UNAVAILABLE" });
			expect(recorded).toHaveLength(1);
			expect(await bindingsOf(jobId)).toEqual([]);
			expect(await doc.counts()).toEqual(state({ grants: 0, issues: 0 }));
			expect(errors).toEqual([]);
			appClock = Date.now;
			expect(await makeRuns({ recordBinding }).start(owner, mandate)).toMatchObject({
				ok: true,
				code: "APPLIED",
			});
			expect(await bindingsOf(jobId)).toHaveLength(1);
		}, 60_000);

		test("keeps one run per job across a restore, and cancelling reaches both epochs", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			const before = await makeRuns({ recordBinding }).start(owner, mandate);
			if (!before.ok) throw new Error(before.code);
			const bindings = await bindingsOf(jobId);
			epoch = { name: "epoch-2", sequence: "2" };
			try {
				const jobs = makeRuns({
					recordBinding,
					authority: makeAuthority({ authorityEpoch: "epoch-2" }).agentRunAuthority(),
				});
				// The old job is bound for good: its key cannot start a second run in the new epoch.
				expect(await jobs.start(owner, mandate)).toEqual({ ok: false, code: "CONFLICT" });
				expect(await bindingsOf(jobId)).toEqual(bindings);
				expect(await doc.counts()).toEqual(state());
				const next = await insertJob(doc);
				const after = await jobs.start(owner, doc.mandate({ idempotencyKey: next }));
				if (!after.ok) throw new Error(after.code);
				expect(after).toMatchObject({ code: "APPLIED", run: { restoreEpoch: "epoch-2" } });
				expect(await revoked(before.run)).toBe(false);
				await cancelJob(jobs, jobId);
				expect([await revoked(before.run), await revoked(after.run)]).toEqual([true, false]);
				await cancelJob(jobs, next);
				expect(await revoked(after.run)).toBe(true);
				expect(await doc.counts()).toEqual(state({ grants: 2, issues: 2 }));
				expect(errors).toEqual([]);
			} finally {
				epoch = { name: "epoch-1", sequence: "1" };
			}
		}, 60_000);
	});
});

test("the emitted declarations name neither the agent-runs entry point nor its internals", () => {
	const root = join(import.meta.dir, "..", "dist");
	const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) =>
		file.endsWith(".d.ts"),
	);
	expect(files.length).toBeGreaterThan(20);
	for (const file of files)
		expect([file, readFileSync(join(root, file), "utf8")]).toEqual([
			file,
			expect.not.stringMatching(
				/agent-runs|agent-run-|AgentRun(?!Authority\b)|createAgentRunAttemptRuntime|isAgentRunKey/,
			),
		]);
});
