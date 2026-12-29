/**
 * Mandate requests on a real PostgreSQL server: the store contract, the scenarios shared with
 * SQLite, the races between deciders on separate connections, and the migration.
 *
 * A race waits at an explicit statement barrier. A test that needs one side to wait for the other
 * proves it with `pg_blocking_pids()`, never with a fixed delay.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { trustedResource, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { mandateRequestStoreContract } from "@rolebook/sharing-testkit/mandate-requests";
import { Pool } from "pg";
import {
	alice,
	bob,
	createAgentRunFixture,
	delegatedAttempts,
	documentSharing,
	FOLDERS,
	IDENTITIES,
	owner,
	policy,
	service,
	state,
	STOPPED,
} from "../../sharing/tests/agent-run-scenarios.js";
import {
	CONFLICT,
	createMandateRequestFixture,
	databaseClock,
	issued,
	mandateRequestScenarios,
	readDatabaseClock,
	REFUSED,
	REJECTED,
	UNUSED_STORAGE,
} from "../../sharing/tests/mandate-request-scenarios.js";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	sharingTables,
	withSerializableRetry,
	type MutationReceipt,
} from "../src/index.js";
import {
	createPostgresMandateRequestMigrations,
	createPostgresMandateRequestStore,
} from "../src/mandate-requests.js";
import type { SerializablePostgresTransaction } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const TABLE = "rolebook_mandate_request_v1";

/** The shared scenarios write `?` placeholders. */
function numbered(sql: string) {
	let index = 0;
	return sql.replaceAll("?", () => {
		index += 1;
		return `$${index}`;
	});
}

suite("PostgreSQL mandate requests", () => {
	const schema = `requests_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		connectionTimeoutMillis: 20_000,
		options: `-c search_path=${schema} -c statement_timeout=10000`,
	});
	/** Runs once, before the next matching statement, with the backend that issues it. */
	let hooks: { readonly match: RegExp; readonly run: (pid: number) => Promise<void> }[] = [];
	/** Statements with this text are answered with two rows. */
	let doubled: string | undefined;
	/** Every barrier a test opened, so a failing test never leaves a transaction parked. */
	const barriers: (() => void)[] = [];
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			// Sent by the server when the connection opens; `@types/pg` does not declare it.
			const { processID } = client as unknown as { readonly processID: number };
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					const hook = hooks.find((item) => item.match.test(sql));
					if (hook) {
						hooks = hooks.filter((item) => item !== hook);
						await hook.run(processID);
					}
					const result = await client.query(sql, values);
					if (doubled && sql.includes(doubled)) return { ...result, rows: [{}, {}] };
					const rows = readDatabaseClock(sql, result.rows);
					return rows === result.rows ? result : { ...result, rows: [...rows] };
				},
				release: (error) => client.release(error),
			};
		},
	});
	/** Holds the next connection to issue a matching statement until `release()`. */
	const holdAt = (match: RegExp) => {
		const reached = Promise.withResolvers<number>();
		const released = Promise.withResolvers<undefined>();
		const release = () => released.resolve(undefined);
		barriers.push(release);
		hooks.push({
			match,
			run: async (pid) => {
				reached.resolve(pid);
				await released.promise;
			},
		});
		return { reached: reached.promise, release };
	};
	/** The backend that issues the next matching statement. It is not held. */
	const backendAt = (match: RegExp) => {
		const reached = Promise.withResolvers<number>();
		hooks.push({ match, run: async (pid) => reached.resolve(pid) });
		return reached.promise;
	};
	/** Resolves once the backend `waiter` waits for a lock that the backend `holder` itself holds. */
	const blockedBy = async (waiter: Promise<number>, holder: number) => {
		const pid = await waiter;
		expect(pid).not.toBe(holder);
		for (const deadline = Date.now() + 8000; Date.now() < deadline; await Bun.sleep(5)) {
			const { rows } = await pool.query("SELECT pg_blocking_pids($1) AS pids", [pid]);
			if (rows[0].pids.includes(holder)) return;
		}
		throw new Error(`Backend ${pid} never waited for ${holder}`);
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
		return rows[0] && { incarnationId: String(rows[0].incarnation_id) };
	};
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	const runs = createAgentRunFixture<SerializablePostgresTransaction, MutationReceipt>({
		...UNUSED_STORAGE,
		failAt: UNUSED_STORAGE.loseCommitAfter,
		query: async (sql, values = []) => (await executor.query(numbered(sql), [...values])).rows,
		queryIn: async (tx, sql, values) => (await tx.query(numbered(sql), values)).rows,
		tables,
		delegationTables: delegation.tables,
		now: "now()",
		resolveAnchor,
		createAuthority: () =>
			createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "epoch-1",
				journalPrefix: "doc",
				managed: {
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
					fields: [{ field: "title", column: "title", codec: "text" }],
				},
				delegatedAttempts,
				delegatedWriteAuthority: { service, resolveAnchor },
			}),
		initializeDocument: (tenantId, resourceId) =>
			adapter.initializeResource({
				tenantId,
				resourceId,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			}),
	});
	const fixture = createMandateRequestFixture(
		runs,
		createPostgresMandateRequestStore({ schema }),
		TABLE,
	);
	const { makeRequests, stopRun, filed, stored, bindRun } = fixture;
	const { errors } = runs;
	const migrate = (over: { schema?: string; tablePrefix?: string } = {}) =>
		applyPostgresMigrations(executor, createPostgresMandateRequestMigrations({ schema, ...over }));

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		for (const sql of [
			"CREATE TABLE folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
			"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL DEFAULT 'home',title TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
			"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
			"CREATE TABLE agent_job(tenant_id TEXT NOT NULL,job_id TEXT NOT NULL,owner_type TEXT NOT NULL,owner_id TEXT NOT NULL,mandate TEXT NOT NULL,PRIMARY KEY(tenant_id,job_id))",
			...createResourceSharingMigrations(descriptor).map((migration) => migration.sql),
			...createPolicyStoreMigrations().map((migration) => migration.sql),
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
		await migrate();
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
	}, 120_000);
	afterEach(() => {
		hooks = [];
		databaseClock.ahead = 0;
		for (const open of barriers.splice(0)) open();
		runs.reset();
	});
	afterAll(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	describe("store contract", () => {
		const cases = mandateRequestStoreContract<SerializablePostgresTransaction>({
			async create() {
				const tablePrefix = `case_${crypto.randomUUID().slice(0, 8)}`;
				await migrate({ tablePrefix });
				return {
					store: createPostgresMandateRequestStore({ schema, tablePrefix }),
					transaction: (work) => withSerializableRetry(executor, work),
				};
			},
		});
		for (const item of cases) test(item.name, () => item.run(), 60_000);
	});

	mandateRequestScenarios(fixture, {
		async withoutChecks(work) {
			const { rows } = await pool.query(
				"SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=$1::regclass AND conname='mandate_request_state'",
				[TABLE],
			);
			await pool.query(`ALTER TABLE ${TABLE} DROP CONSTRAINT mandate_request_state`);
			try {
				await work();
			} finally {
				await pool.query(
					`ALTER TABLE ${TABLE} ADD CONSTRAINT mandate_request_state ${rows[0].definition}`,
				);
			}
		},
		// The store refuses the table before it reads a row.
		refusal: `error: rolebook delegation table ${TABLE} has unexpected constraints`,
		instant: (at) => new Date(at).toISOString(),
	});

	describe("races", () => {
		const REQUEST_LOCK = new RegExp(`${TABLE}.*FOR UPDATE`, "s");
		const SETTLE = new RegExp(`^UPDATE .*${TABLE}`);
		const GRANT_SHARE_LOCK = new RegExp(`${delegation.tables.grant}.*FOR SHARE`, "s");
		const GRANT_UPDATE_LOCK = new RegExp(`${delegation.tables.grant}.*FOR UPDATE`, "s");
		const RESOURCE_LOCK = new RegExp(`FROM "${schema}"\\."document"\\s.*FOR SHARE`, "s");
		const RESOURCE_WRITE = new RegExp(`FROM "${schema}"\\."document"\\s.*FOR UPDATE`, "s");
		const isIssued = { ok: true, decision: "issue", code: "APPLIED" };
		type Doc = Awaited<ReturnType<typeof runs.document>>;
		/** One sharing mutation through the adapter's ordinary writer. */
		const mutate = async (
			doc: Doc,
			actor: ResourceRef,
			mutation: Parameters<typeof adapter.applyMutation>[0]["mutation"],
		) => {
			const { rows } = await pool.query(
				"SELECT version, rolebook_sharing_revision::text AS revision FROM document WHERE id=$1",
				[doc.id],
			);
			const key = crypto.randomUUID();
			return adapter.applyMutation({
				tenantId: "tenant",
				resourceId: doc.id,
				expectedResourceVersion: rows[0].version,
				expectedSharingRevision: rows[0].revision,
				expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
				actor,
				requiredEligibleSubjects: [alice, bob],
				idempotencyKey: key,
				idempotencyFingerprint: key,
				mutation,
				audit: {
					id: key,
					tenantId: "tenant",
					resourceType: "document",
					resourceId: doc.id,
					actor,
					action: "member.granted",
					occurredAt: new Date(),
					idempotencyKey: key,
				},
			});
		};
		/** Bob owns the document. Alice, who owns the run, may edit it as a member. */
		const editedByMember = async (doc: Doc) => {
			await pool.query(`UPDATE ${tables.owner} SET subject_id='bob' WHERE resource_id=$1`, [
				doc.id,
			]);
			await runs.addMember(doc, alice, "editor");
		};
		const grants = async () =>
			(await pool.query(`SELECT count(*)::int AS count FROM ${delegation.tables.grant}`)).rows[0]
				.count;
		const applied = async (result: Promise<unknown>) =>
			expect(await result).toMatchObject({ status: "applied" });

		test.each<[string, (doc: Doc) => Promise<unknown>, (doc: Doc) => Promise<unknown>]>([
			[
				"an ownership transfer",
				async () => {},
				(doc) => applied(mutate(doc, alice, { kind: "transferOwnership", to: bob })),
			],
			[
				"a revoked membership",
				editedByMember,
				(doc) => applied(mutate(doc, bob, { kind: "revokeMember", subject: alice })),
			],
			[
				"an explicit deny",
				editedByMember,
				(doc) => applied(mutate(doc, bob, { kind: "changeRole", subject: alice, role: "blocked" })),
			],
			[
				"a deletion",
				async () => {},
				(doc) => pool.query("DELETE FROM document WHERE id=$1", [doc.id]),
			],
			[
				"a replacement under the same ID",
				async () => {},
				async (doc) => {
					const client = await pool.connect();
					let inTransaction = false;
					let destroy = false;
					try {
						await client.query("BEGIN");
						inTransaction = true;
						await client.query("DELETE FROM document WHERE id=$1", [doc.id]);
						await client.query(
							"INSERT INTO document(tenant_id,id,version,parent_id,title) VALUES ('tenant',$1,'1','home','before')",
							[doc.id],
						);
						await client.query(
							`UPDATE ${tables.owner} SET incarnation_id='replacement' WHERE resource_id=$1`,
							[doc.id],
						);
						await client.query("COMMIT");
						inTransaction = false;
					} finally {
						if (inTransaction) {
							try {
								await client.query("ROLLBACK");
							} catch {
								destroy = true;
							}
						}
						client.release(destroy);
					}
				},
			],
		])(
			"%s that commits before the approval locks its target issues nothing",
			async (...args) => {
				const [, prepare, change] = args;
				const requests = makeRequests();
				const { doc, requestId } = await filed(requests);
				await prepare(doc);
				expect(await requests.review(owner, requestId)).toMatchObject({ ok: true });
				const before = await grants();
				// The approval has read the request, so its snapshot is older than the change.
				const held = holdAt(RESOURCE_LOCK);
				const deciding = requests.decide(owner, requestId, "issue");
				await held.reached;
				await change(doc);
				held.release();
				expect(await deciding).toEqual(REFUSED);
				expect(await stored(requestId)).toMatchObject({ state: "pending", grant_id: null });
				expect(await grants()).toBe(before);
				expect(errors).toEqual([]);
			},
			60_000,
		);

		test.each<[string, (doc: Doc) => Promise<unknown>, (doc: Doc) => ReturnType<typeof mutate>]>([
			[
				"an ownership transfer",
				async () => {},
				(doc) => mutate(doc, alice, { kind: "transferOwnership", to: bob }),
			],
			[
				"a revoked membership",
				editedByMember,
				(doc) => mutate(doc, bob, { kind: "revokeMember", subject: alice }),
			],
		])(
			"%s waits for an approval that locked the target, and then ends its access",
			async (...args) => {
				const [, prepare, change] = args;
				const requests = makeRequests();
				const { doc, requestId } = await filed(requests);
				await prepare(doc);
				const held = holdAt(SETTLE);
				const deciding = requests.decide(owner, requestId, "issue");
				const holder = await held.reached;
				const waiting = backendAt(RESOURCE_WRITE);
				const changing = change(doc);
				await blockedBy(waiting, holder);
				held.release();
				const decided = await deciding;
				if (!decided.ok || decided.decision !== "issue") throw new Error("Not issued");
				await applied(changing);
				const run = await bindRun(decided.run);
				expect(await run.update("turn-1", doc.update())).toMatchObject(REFUSED);
				expect(await doc.counts()).toMatchObject({ grants: 2, receipts: 0 });
				expect(errors).toEqual([]);
			},
			60_000,
		);

		test("issue and issue: the second waits, retries and answers with the same run", async () => {
			const requests = makeRequests();
			const { doc, requestId } = await filed(requests);
			const held = holdAt(SETTLE);
			const first = requests.decide(owner, requestId, "issue");
			const holder = await held.reached;
			const waiting = backendAt(REQUEST_LOCK);
			const second = requests.decide(owner, requestId, "issue");
			await blockedBy(waiting, holder);
			held.release();
			const [one, two] = await Promise.all([first, second]);
			expect(one).toMatchObject(isIssued);
			expect(two).toEqual({ ...one, code: "ALREADY_APPLIED" } as typeof two);
			expect(await doc.counts()).toEqual(issued());
			expect(errors).toEqual([]);
		}, 60_000);

		test.each([
			["issue", "reject"],
			["reject", "issue"],
		] as const)(
			"%s and %s: the first to lock the request wins",
			async (winner, loser) => {
				const requests = makeRequests();
				const { doc, requestId } = await filed(requests);
				const held = holdAt(SETTLE);
				const first = requests.decide(owner, requestId, winner);
				const holder = await held.reached;
				const waiting = backendAt(REQUEST_LOCK);
				const second = requests.decide(owner, requestId, loser);
				await blockedBy(waiting, holder);
				held.release();
				expect(await first).toMatchObject(winner === "issue" ? isIssued : REJECTED);
				expect(await second).toEqual(CONFLICT);
				expect(await stored(requestId)).toMatchObject({
					state: winner === "issue" ? "issued" : "rejected",
				});
				expect(await doc.counts()).toEqual(winner === "issue" ? issued() : state());
				expect(errors).toEqual([]);
			},
			60_000,
		);

		test("cancel and issue: a request withdrawn first issues nothing", async () => {
			const requests = makeRequests();
			const { doc, origin, requestId } = await filed(requests);
			const held = holdAt(SETTLE);
			const cancelling = requests.cancel(origin, requestId);
			const holder = await held.reached;
			const waiting = backendAt(REQUEST_LOCK);
			const deciding = requests.decide(owner, requestId, "issue");
			await blockedBy(waiting, holder);
			held.release();
			expect(await cancelling).toEqual(STOPPED);
			expect(await deciding).toEqual(CONFLICT);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("issue and cancel: a request approved first can no longer be withdrawn", async () => {
			const requests = makeRequests();
			const { doc, origin, requestId } = await filed(requests);
			const held = holdAt(SETTLE);
			const deciding = requests.decide(owner, requestId, "issue");
			const holder = await held.reached;
			const waiting = backendAt(REQUEST_LOCK);
			const cancelling = requests.cancel(origin, requestId);
			await blockedBy(waiting, holder);
			held.release();
			expect(await deciding).toMatchObject(isIssued);
			expect(await cancelling).toEqual(REFUSED);
			expect(await stored(requestId)).toMatchObject({ state: "issued" });
			expect(await doc.counts()).toEqual(issued());
			expect(errors).toEqual([]);
		}, 60_000);

		test("a request that lapses while its approval waits for a lock issues nothing", async () => {
			const requests = makeRequests({ requestTtlMs: 1500 });
			const { doc, requestId } = await filed(requests);
			const client = await pool.connect();
			let inTransaction = false;
			let destroy = false;
			try {
				await client.query("BEGIN");
				inTransaction = true;
				const { rows } = await client.query(
					`SELECT expires_at, pg_backend_pid() AS pid FROM ${TABLE} WHERE request_id=$1 FOR UPDATE`,
					[requestId],
				);
				const waiting = backendAt(REQUEST_LOCK);
				const deciding = requests.decide(owner, requestId, "issue");
				await blockedBy(waiting, rows[0].pid);
				// The approval's transaction began before this instant. Only a clock read after the lock
				// is granted can see it.
				await client.query(
					"SELECT pg_sleep(greatest(0, $1::bigint / 1000.0 - extract(epoch FROM clock_timestamp()) + 0.01))",
					[rows[0].expires_at],
				);
				await client.query("ROLLBACK");
				inTransaction = false;
				expect(await deciding).toEqual(CONFLICT);
			} finally {
				if (inTransaction) {
					try {
						await client.query("ROLLBACK");
					} catch {
						destroy = true;
					}
				}
				client.release(destroy);
			}
			expect(await stored(requestId)).toMatchObject({ state: "pending", grant_id: null });
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("stopping the origin run before its approval locks it issues nothing", async () => {
			const requests = makeRequests();
			const { doc, origin, requestId } = await filed(requests);
			const held = holdAt(GRANT_SHARE_LOCK);
			const deciding = requests.decide(owner, requestId, "issue");
			await held.reached;
			expect(await stopRun(origin)).toEqual(STOPPED);
			held.release();
			// The first attempt fails to serialize. The retry reads the stopped run.
			expect(await deciding).toEqual(REFUSED);
			expect(await stored(requestId)).toMatchObject({ state: "pending", grant_id: null });
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("stopping the origin run waits for an approval that locked it, and ends only that run", async () => {
			const requests = makeRequests();
			const { doc, origin, requestId } = await filed(requests);
			const held = holdAt(SETTLE);
			const deciding = requests.decide(owner, requestId, "issue");
			const holder = await held.reached;
			const waiting = backendAt(GRANT_UPDATE_LOCK);
			const stopping = stopRun(origin);
			await blockedBy(waiting, holder);
			held.release();
			const decided = await deciding;
			if (!decided.ok || decided.decision !== "issue") throw new Error("Not issued");
			expect(await stopping).toEqual(STOPPED);
			expect(await runs.revoked(origin)).toBe(true);
			const run = await bindRun(decided.run);
			expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
			expect(errors).toEqual([]);
		}, 60_000);

		test("a duplicate submission that loses the insert race answers with the stored request", async () => {
			const requests = makeRequests();
			const doc = await runs.document();
			const origin = await fixture.readOnly(doc);
			const proposal = fixture.proposal(doc.id);
			// Both looked the key up before either stored it.
			const inserts = [1, 2].map(() => holdAt(new RegExp(`^INSERT INTO .*${TABLE}`)));
			const acks = [1, 2].map(() => requests.submit(origin, proposal, "same-key"));
			await Promise.all(inserts.map(({ reached }) => reached));
			for (const { release } of inserts) release();
			const [one, two] = await Promise.all(acks);
			if (!one?.ok || !two?.ok) throw new Error("Both submissions must be acknowledged");
			expect([one.code, two.code].sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
			expect(two.requestId).toBe(one.requestId);
			const other = await requests.submit(
				origin,
				{ ...proposal, expiresAt: proposal.expiresAt - 1 },
				"same-key",
			);
			expect(other).toEqual(CONFLICT);
			expect(errors).toEqual([]);
		}, 60_000);

		test("a request that arrives twice at once is stored once", async () => {
			const requests = makeRequests();
			const doc = await runs.document();
			const origin = await fixture.readOnly(doc);
			const proposal = fixture.proposal(doc.id);
			const acks = await Promise.all(
				[1, 2].map(() => requests.submit(origin, proposal, "same-key")),
			);
			expect(acks.map((ack) => ack.ok && ack.code).sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
			expect(new Set(acks.map((ack) => ack.ok && ack.requestId)).size).toBe(1);
			expect(errors).toEqual([]);
		}, 60_000);

		test("concurrent requests of one run cannot exceed its cap", async () => {
			const requests = makeRequests({ maxPendingPerRun: 1 });
			const doc = await runs.document();
			const origin = await fixture.readOnly(doc);
			const acks = await Promise.all(
				["a", "b"].map((key) => requests.submit(origin, fixture.proposal(doc.id), key)),
			);
			expect(acks.filter((ack) => ack.ok)).toHaveLength(1);
			const { rows } = await pool.query(
				`SELECT count(*)::int AS count FROM ${TABLE} WHERE origin_run_id=$1`,
				[origin.runId],
			);
			expect(rows[0].count).toBe(1);
			expect(errors).toEqual([]);
		}, 60_000);
	});

	/** Changes that leave the names in place and break what the store relies on. */
	const drift = (prefix: string) => {
		const table = `${prefix}_mandate_request_v1`;
		const [runKey, ownerPage] = [
			`${prefix}_mandate_request_run_key`,
			`${prefix}_mandate_request_owner_idx`,
		];
		const run = "tenant_id, audience, origin_run_id, idempotency_key";
		const page = "tenant_id, audience, owner_type, owner_id, request_id";
		const replace = (index: string, definition: string) =>
			`DROP INDEX ${index}; CREATE ${definition}`;
		return [
			replace(runKey, `UNIQUE INDEX ${runKey} ON ${table} (${run}) WHERE state = 'pending'`),
			replace(runKey, `INDEX ${runKey} ON ${table} (${run})`),
			replace(runKey, `UNIQUE INDEX ${runKey} ON ${table} (${run}, request_id)`),
			replace(runKey, `UNIQUE INDEX ${runKey} ON ${table} (${run}) INCLUDE (state)`),
			replace(runKey, `UNIQUE INDEX ${runKey} ON ${table} (${run} DESC)`),
			replace(runKey, `UNIQUE INDEX ${runKey} ON ${table} (${run} text_pattern_ops)`),
			replace(runKey, `UNIQUE INDEX ${runKey} ON ${table} (${run} COLLATE pg_catalog."C")`),
			replace(ownerPage, `INDEX ${ownerPage} ON ${table} (${page})`),
			replace(ownerPage, `INDEX ${ownerPage} ON ${table} (${page} COLLATE pg_catalog."C" DESC)`),
			replace(ownerPage, `INDEX ${ownerPage} ON ${table} (tenant_id, request_id)`),
			`DROP INDEX ${ownerPage}`,
			`CREATE UNIQUE INDEX ${prefix}_extra ON ${table} (tenant_id, idempotency_key)`,
			`ALTER TABLE ${table} DROP CONSTRAINT ${prefix}_mandate_request_v1_pkey`,
			`ALTER TABLE ${table} ALTER COLUMN idempotency_key TYPE text COLLATE pg_catalog."C"`,
			`ALTER TABLE ${table} DROP CONSTRAINT mandate_request_state, ADD CONSTRAINT mandate_request_state CHECK (state <> '')`,
			`ALTER TABLE ${table} DROP CONSTRAINT mandate_request_validity, ADD CONSTRAINT mandate_request_validity CHECK ((created_at >= 0) AND (created_at < expires_at) AND ((decided_at IS NULL) OR (decided_at >= 0))) NOT VALID`,
		];
	};

	describe("migration", () => {
		let tablePrefix = "";
		let table = "";
		beforeEach(() => {
			tablePrefix = `m_${crypto.randomUUID().slice(0, 8)}`;
			table = `${tablePrefix}_mandate_request_v1`;
		});
		/** Every relation, column, constraint and index of the schema, and what it holds. */
		const catalog = async () => {
			const { rows } = await pool.query(
				`SELECT c.oid::text AS oid, c.relname, c.relkind::text AS kind,
				   (SELECT json_agg(json_build_array(a.attnum, a.attname, a.atttypid, a.attnotnull) ORDER BY a.attnum)
				    FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0) AS columns,
				   (SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname)
				    FROM pg_constraint k WHERE k.conrelid = c.oid) AS constraints
				 FROM pg_class c WHERE c.relnamespace = $1::regnamespace ORDER BY c.oid`,
				[schema],
			);
			return rows as { relname: string }[];
		};

		test("only adds its table and indexes, and running it again changes nothing", async () => {
			const { doc, requestId } = await filed();
			const before = await catalog();
			await migrate({ tablePrefix });
			const after = await catalog();
			expect(after.filter(({ relname }) => !relname.startsWith(tablePrefix))).toEqual(before);
			expect(after.filter(({ relname }) => relname.startsWith(tablePrefix))).toHaveLength(4);
			await migrate({ tablePrefix });
			await migrate();
			expect(await catalog()).toEqual(after);
			expect(await stored(requestId)).toMatchObject({ state: "pending" });
			expect(await doc.counts()).toEqual(state());
		}, 60_000);

		test("refuses an installed table that differs, even when the ledger is gone", async () => {
			for (const change of [
				`ALTER TABLE ${table} ADD COLUMN extra text`,
				`ALTER TABLE ${table} ALTER COLUMN state DROP NOT NULL`,
				`ALTER TABLE ${table} DROP CONSTRAINT mandate_request_state`,
				`DROP INDEX ${tablePrefix}_mandate_request_run_key`,
				...drift(tablePrefix),
			]) {
				const [step] = createPostgresMandateRequestMigrations({ schema, tablePrefix });
				if (!step) throw new Error("Missing migration");
				const store = createPostgresMandateRequestStore({ schema, tablePrefix });
				const use = () => withSerializableRetry(executor, (tx) => store.session(tx));
				await pool.query(step.sql);
				await use();
				await pool.query(change);
				await expect(pool.query(step.sql)).rejects.toThrow(/mandate_request/);
				// The store of a process that is already running refuses it too.
				await expect(use()).rejects.toThrow(/mandate_request/);
				await pool.query(`DROP TABLE ${table}`);
			}
		}, 60_000);

		test("a replaced index stops a transaction that still sees the old one", async () => {
			await migrate({ tablePrefix });
			const store = createPostgresMandateRequestStore({ schema, tablePrefix });
			const index = `${tablePrefix}_mandate_request_run_key`;
			let attempts = 0;
			await expect(
				withSerializableRetry(executor, async (tx) => {
					attempts += 1;
					await tx.query("SELECT 1");
					await pool.query(
						`DROP INDEX ${index}; CREATE INDEX ${index} ON ${table} (tenant_id, audience, origin_run_id, idempotency_key)`,
					);
					await store.session(tx);
				}),
			).rejects.toThrow(/missing or incompatible index/);
			expect(attempts).toBe(1);
		}, 60_000);

		test("the table cannot change while a transaction of the store is open", async () => {
			await migrate({ tablePrefix });
			const store = createPostgresMandateRequestStore({ schema, tablePrefix });
			await withSerializableRetry(executor, async (tx) => {
				await store.session(tx);
				const client = await pool.connect();
				try {
					await client.query("SET lock_timeout = '50ms'");
					await expect(
						client.query(`DROP INDEX ${tablePrefix}_mandate_request_run_key`),
					).rejects.toThrow("lock timeout");
				} finally {
					await client.query("RESET lock_timeout");
					client.release();
				}
			});
		}, 60_000);

		test("two rows for one key stop the store instead of answering with either", async () => {
			await migrate({ tablePrefix });
			const store = createPostgresMandateRequestStore({ schema, tablePrefix });
			doubled = `"${table}" WHERE tenant_id`;
			try {
				await expect(
					withSerializableRetry(executor, async (tx) => (await store.session(tx)).read("t", "r")),
				).rejects.toThrow("dependency_unavailable");
			} finally {
				doubled = undefined;
			}
		}, 60_000);

		test("the store refuses a missing table and a transaction it does not know", async () => {
			const store = createPostgresMandateRequestStore({ schema, tablePrefix });
			await expect(
				withSerializableRetry(executor, async (tx) => (await store.session(tx)).read("t", "r")),
			).rejects.toThrow();
			await expect(
				store.session({ query: executor.query } as unknown as SerializablePostgresTransaction),
			).rejects.toThrow(TypeError);
			for (const options of [
				{ schema, tablePrefix: 'x"; DROP TABLE document; --' },
				{ schema: "" },
				{ schema, tablePrefix: "p".repeat(60) },
			]) {
				expect(() => createPostgresMandateRequestStore(options)).toThrow();
				expect(() => createPostgresMandateRequestMigrations(options)).toThrow();
			}
		}, 60_000);

		test("a table whose rows PostgreSQL could hide or rewrite stops the store", async () => {
			const store = createPostgresMandateRequestStore({ schema });
			const requests = `${schema}.${TABLE}`;
			for (const change of [
				`ALTER TABLE ${requests} ENABLE ROW LEVEL SECURITY`,
				`ALTER TABLE ${requests} SET UNLOGGED`,
				`CREATE RULE keep AS ON DELETE TO ${requests} DO INSTEAD NOTHING`,
			]) {
				// The refusal rolls the change back.
				await expect(
					withSerializableRetry(executor, async (tx) => {
						await tx.query(change);
						await store.session(tx);
					}),
				).rejects.toThrow("dependency_unavailable");
			}
			await withSerializableRetry(executor, (tx) => store.session(tx));
		}, 60_000);
	});
});
