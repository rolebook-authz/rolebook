/**
 * Agent runs on a real PostgreSQL server: the scenarios shared with SQLite, the races between owner
 * and agent on separate connections, and the application binding recipe of the public guide.
 *
 * Races meet at explicit statement barriers. A test that needs one side to wait for the other proves
 * it with `pg_blocking_pids()` on those two backends, never with a fixed delay.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createSharingClient } from "@rolebook/client";
import { trustedResource, type ResourceRef } from "@rolebook/core";
import { createDelegatedDispatch, createSharingHandler } from "@rolebook/server";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { AgentRunBindingConflictError, type AgentRunBinding } from "@rolebook/sharing/agent-runs";
import * as delegationRuntime from "@rolebook/sharing/internal/delegation";
import { Pool } from "pg";
import {
	agent,
	agentContext,
	agentRunLifecycleScenarios,
	agentRunScenarios,
	alice,
	createAgentRunFixture,
	delegatedAttempts,
	documentSharing,
	EDITED,
	FOLDERS,
	IDENTITIES,
	owner,
	policy,
	service,
	state,
	STOPPED,
} from "../../sharing/tests/agent-run-scenarios.js";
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

/** The shared scenarios write `?` placeholders. */
function numbered(sql: string) {
	let index = 0;
	return sql.replaceAll("?", () => {
		index += 1;
		return `$${index}`;
	});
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
	const statements = { count: 0 };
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
					statements.count += 1;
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
		fixture.reset();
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
	const fixture = createAgentRunFixture<SerializablePostgresTransaction, MutationReceipt>({
		query: async (sql, values = []) => (await executor.query(numbered(sql), [...values])).rows,
		queryIn: async (tx, sql, values) => (await tx.query(numbered(sql), values)).rows,
		failAt,
		loseCommitAfter: (match) =>
			hooks.push({
				at: "after",
				match,
				times: 1,
				run: async () => {
					failAt("after", /^COMMIT$/);
				},
			}),
		statements,
		commitOutcomeUnknown: "PostgresCommitOutcomeUnknownError",
		tables,
		delegationTables: delegation.tables,
		now: "now()",
		resolveAnchor,
		createAuthority: ({ resolveAnchor: resolver, managedMove: moves, ...over } = {}) =>
			makeAuthority({
				...over,
				...(moves && { managedMove }),
				...(resolver && { delegatedWriteAuthority: { service, resolveAnchor: resolver } }),
			}),
		initializeDocument: (tenantId, resourceId) =>
			adapter.initializeResource({
				tenantId,
				resourceId,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			}),
		copyGrant: (id) =>
			pool.query(
				`INSERT INTO ${delegation.tables.grant}
				 SELECT (jsonb_populate_record(g, '{"tenant_id":"tenant-2"}')).*
				 FROM ${delegation.tables.grant} g WHERE tenant_id='tenant' AND id=$1`,
				[id],
			),
		lookupReceipt: (_writes, idempotencyKey) =>
			createPostgresProtectedWriteReceipts({ receiptRoute: protectedWrites.receiptRoute() })
				.forScope(agentContext)
				.lookup({ idempotencyKey }),
		resolveOverHttp(dispatch, input, onInternalError) {
			const handler = createSharingHandler({
				sharing,
				getContext: () => agentContext,
				delegatedDispatch: createDelegatedDispatch(dispatch),
				onInternalError,
			});
			return createSharingClient({
				baseUrl: "http://rolebook.test",
				fetch: (url, init) => handler(new Request(url, init)),
			}).delegated.resolveOutcome(input);
		},
		recordBinding,
	});
	const {
		errors,
		makeRuns,
		runs,
		document,
		start,
		bind,
		revoked,
		setEligible,
		uncertain,
		insertJob,
		bindingsOf,
		cancelJob,
		OUTCOME_INSERT,
	} = fixture;

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		for (const sql of [
			"CREATE TABLE folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
			"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL DEFAULT 'home',title TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
			"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
			...createResourceSharingMigrations(descriptor).map((migration) => migration.sql),
			...createPolicyStoreMigrations().map((migration) => migration.sql),
			JOB_SCHEMA,
		])
			await executor.query(sql);
		for (const folder of FOLDERS)
			await pool.query("INSERT INTO folder VALUES ($1,$2,$3,$4)", [...folder]);
		for (const identity of IDENTITIES)
			await pool.query(
				"INSERT INTO identity_projection VALUES ($1,$2,$3,true,1,'[]','[]','{}',NULL)",
				[...identity],
			);
		await applyPostgresMigrations(executor, createProtectedWriteMigrations({ tablePrefix: "doc" }));
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: { document: { adapter, ...documentSharing } },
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
	}, 120_000);
	afterAll(async () => {
		mock.module(DELEGATION, () => originalRuntime);
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	const RECEIPT_INSERT = new RegExp(`INSERT INTO .*${delegation.tables.writeIdempotency}`, "s");
	const GRANT_SHARE_LOCK = new RegExp(`${delegation.tables.grant}.*FOR SHARE`, "s");
	const GRANT_UPDATE_LOCK = new RegExp(`${delegation.tables.grant}.*FOR UPDATE`, "s");
	const IDENTITY_LOCK = /identity_projection.*FOR (SHARE|UPDATE|KEY SHARE)/s;
	const DISABLE = /^UPDATE identity_projection/;

	agentRunLifecycleScenarios(fixture);
	agentRunScenarios(fixture);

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

	describe("the binding recipe on PostgreSQL", () => {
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
