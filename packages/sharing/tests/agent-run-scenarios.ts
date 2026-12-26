/**
 * Agent runs on a real store. The PostgreSQL and SQLite suites run the SAME scenarios over their own
 * persistence, so both adapters are held to one contract. Each suite adds only the races and the
 * lock behavior of its own database.
 */
import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createDelegatedAttemptSealer,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	generateListingCursorKey,
	type DelegatedAttemptHandle,
	type DelegatedDispatchOptions,
	type DelegatedWriteOptions,
	type ResolvedOutcome,
	type RestoreEpochAuthority,
	type TenantContext,
} from "@rolebook/sharing";
import {
	createAgentRuns,
	type AgentRunAuthority,
	type AgentRunBinding,
	type AgentRunRef,
	type AgentRunsOptions,
	type RunAttemptHandle,
	type RunUpdate,
	type TaskMandate,
	type VerifiedRun,
} from "@rolebook/sharing/agent-runs";
import * as delegationRuntime from "@rolebook/sharing/internal/delegation";

export const alice = { type: "user", id: "alice" } as const;
export const bob = { type: "user", id: "bob" } as const;
export const agent = { type: "agent", id: "writer" } as const;
export const owner: TenantContext = { tenantId: "tenant", actor: alice };
export const agentContext: TenantContext = { tenantId: "tenant", actor: agent };
export const AUDIENCE = "documents-api";
export const LEASE_END = 253402300799999;
export const STOPPED = { ok: true, code: "APPLIED" } as const;
/** One committed edit: its outcome, receipt, decision and document change. */
export const EDITED = { outcomes: 1, receipts: 1, decisions: 1, version: "2", title: "edit 1" };

/** Both databases can run these: the two tenants, their folders, users and agents. */
export const FOLDERS = [
	["tenant", "home", "1", "inc-home"],
	["tenant", "archive", "1", "inc-archive"],
	["tenant-2", "home", "1", "inc-home"],
] as const;
export const IDENTITIES = [
	["tenant", "user", "alice"],
	["tenant", "user", "bob"],
	["tenant", "agent", "writer"],
	["tenant", "agent", "other"],
	["tenant-2", "user", "alice"],
	["tenant-2", "agent", "writer"],
] as const;

export const policy = definePolicy({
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
/** The Sharing configuration of `document`, without its adapter. */
export const documentSharing = {
	ownershipRole: "owner",
	memberRoles: { editor: "editor", blocked: "blocked" },
	actions: { read: "document:read", edit: "document:edit" },
	management: {
		members: "document:edit",
		invitations: "document:edit",
		ownership: "document:edit",
	},
} as const;
export const service = createDelegationGrantService({
	model: createDelegationGrantModel({
		delegableOperations: [
			{ profile: "check", permission: "document:read" },
			{ profile: "managed.update", permission: "document:edit" },
		],
	}),
	registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
	receivingAudience: AUDIENCE,
});

export const control: {
	/** The epoch the restore authority reports. */
	epoch: { name: string; sequence: string };
	/** The application clock, which decides whether an admitted lease still holds. */
	clock: () => number;
	/** Runs while the restore authority answers an admission. */
	onAdmission?: (() => Promise<void>) | undefined;
} = { epoch: { name: "epoch-1", sequence: "1" }, clock: Date.now };
const source: RestoreEpochAuthority = {
	async admitLease({ authority }) {
		await control.onAdmission?.();
		return {
			authority,
			epochSequence: control.epoch.sequence,
			generation: "1",
			restoreEpoch: control.epoch.name,
			observedAtMs: 0,
			expiresAtMs: LEASE_END,
		};
	},
};
/** Every suite configures its protected write adapter with these and `environmentId: "test"`. */
export const delegatedAttempts = {
	source,
	key: generateListingCursorKey(),
	application: "tests",
	authoritySet: "sharing",
	now: () => control.clock(),
};

type Row = Readonly<Record<string, unknown>>;
export type AnchorResolver<Tx> = (
	tx: Tx,
	tenantId: string,
	ref: ResourceRef,
) => Promise<{ incarnationId: string } | undefined>;
type KeyedUpdate = RunUpdate & { readonly idempotencyKey: string };

interface GenericWriter<Receipt> {
	resolveOutcome(token: DelegatedAttemptHandle): Promise<ResolvedOutcome>;
	resolveOutcomeForIntent(token: DelegatedAttemptHandle, intent: unknown): Promise<ResolvedOutcome>;
	withManagedUpdate(
		value: KeyedUpdate,
		delegated?: DelegatedWriteOptions,
	): Promise<{ readonly status: string; readonly receipt: Receipt }>;
	withManagedUpdates(value: object, delegated?: DelegatedWriteOptions): Promise<unknown>;
	withManagedDelete(value: object, delegated?: DelegatedWriteOptions): Promise<unknown>;
	withManagedMove(value: object, delegated?: DelegatedWriteOptions): Promise<unknown>;
	withAuthorizedTransaction(value: object, operation: () => Promise<unknown>): Promise<unknown>;
	withAuthorizedTransaction(
		value: object,
		delegated: DelegatedWriteOptions,
		operation: () => Promise<unknown>,
	): Promise<unknown>;
	lookupReceipt(value: object): Promise<unknown>;
	lookupManagedReceipt(value: KeyedUpdate): Promise<unknown>;
	lookupManagedUpdatesReceipt(value: object): Promise<unknown>;
	lookupManagedDeleteReceipt(value: object): Promise<unknown>;
	lookupManagedMoveReceipt(value: object): Promise<unknown>;
}

/** The part of a protected write adapter these scenarios use. */
export interface ProtectedWrites<Tx, Receipt> {
	agentRunAuthority(): AgentRunAuthority<Tx, Receipt>;
	delegatedDispatchOptions(): DelegatedDispatchOptions<Tx>;
	forScope(scope: TenantContext): GenericWriter<Receipt>;
}

export interface AgentRunStorage<Tx, Receipt> {
	/**
	 * Runs one statement with `?` placeholders outside any run's transaction: on the adapter's own
	 * executor on PostgreSQL, on a connection of the test's own on SQLite.
	 */
	query(sql: string, values?: readonly (string | number | boolean)[]): Promise<readonly Row[]>;
	/** The same on a run's transaction. */
	queryIn(tx: Tx, sql: string, values: readonly string[]): Promise<readonly Row[]>;
	/** Makes the first matching statement of the adapter's connections fail before or after it runs. */
	failAt(at: "before" | "after", match: RegExp): void;
	/** Loses the acknowledgement of the COMMIT that follows the first matching statement. */
	loseCommitAfter(match: RegExp): void;
	/** Statements the adapter's connections issued. */
	readonly statements: { count: number };
	/** The name of the driver error for a COMMIT without an acknowledgement. */
	readonly commitOutcomeUnknown: string;
	readonly tables: { readonly owner: string; readonly member: string };
	readonly delegationTables: {
		readonly grant: string;
		readonly writeIdempotency: string;
		readonly outcome: string;
		readonly decisionEvent: string;
	};
	/** An SQL expression for the current time in a Sharing timestamp column. */
	readonly now: string;
	readonly resolveAnchor: AnchorResolver<Tx>;
	/** Built over `service` and `delegatedAttempts`, in epoch 1 unless overridden. */
	createAuthority(over?: {
		readonly authorityEpoch?: string;
		readonly resolveAnchor?: AnchorResolver<Tx>;
		/** Also configure moves between folders. */
		readonly managedMove?: true;
	}): ProtectedWrites<Tx, Receipt>;
	initializeDocument(tenantId: string, id: string): Promise<unknown>;
	/** Copies one grant row of `tenant` into `tenant-2`. */
	copyGrant(id: string): Promise<unknown>;
	/** The receipt route of this adapter, bound to the agent. */
	lookupReceipt(
		writes: ProtectedWrites<Tx, Receipt>,
		idempotencyKey: string,
	): Promise<Receipt | undefined>;
	/** `sharing.delegated.resolveOutcome` through the generic HTTP handler, as the agent. */
	resolveOverHttp(
		dispatch: DelegatedDispatchOptions<Tx>,
		input: { readonly attemptHandle: DelegatedAttemptHandle; readonly intent: unknown },
		onInternalError: (error: unknown) => void,
	): Promise<unknown>;
	/** The `recordBinding` recipe of the public guide for this database. */
	recordBinding(tx: Tx, binding: AgentRunBinding): Promise<void>;
}

const TALLIED = ["grants", "issues", "outcomes", "voids", "receipts", "decisions"] as const;
type Tally = Record<(typeof TALLIED)[number], number>;
/** The complete `counts()` of a document with one started run and no other effect. */
export const state = (over: Partial<Tally> & { version?: string; title?: string } = {}) => {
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

export function createAgentRunFixture<Tx, Receipt extends { readonly receiptId: string }>(
	storage: AgentRunStorage<Tx, Receipt>,
) {
	const { query, tables, delegationTables: delegated } = storage;
	const errors: unknown[] = [];
	const one = async (sql: string, values: readonly string[] = []): Promise<Row> => {
		const [row] = await query(sql, values);
		if (!row) throw new Error("Expected a row");
		return row;
	};
	/** Built on first use, after the suite has migrated its database. */
	let configured: ProtectedWrites<Tx, Receipt> | undefined;
	const writes = () => {
		configured ??= storage.createAuthority();
		return configured;
	};
	const makeRuns = (over: Partial<AgentRunsOptions<Tx, VerifiedRun, Receipt>> = {}) =>
		createAgentRuns<Tx, VerifiedRun, Receipt>({
			authority: writes().agentRunAuthority(),
			verifyRun: (run) => run,
			maxRunTtlMs: 600_000,
			onInternalError: (error) => errors.push(error),
			...over,
		});
	type Runs = ReturnType<typeof makeRuns>;
	let started: Runs | undefined;
	const facade = () => {
		started ??= makeRuns();
		return started;
	};
	const runs: Runs = {
		start: (context, mandate) => facade().start(context, mandate),
		bind: (credential) => facade().bind(credential),
		stop: (context, run) => facade().stop(context, run),
	};
	/**
	 * Every row of each durable table, whatever it refers to. Nothing is joined, so an orphaned
	 * issuance record, a stray void or a row of another resource shows up too.
	 */
	const TALLY = `SELECT
		(SELECT COUNT(*) FROM ${delegated.grant}) AS grants,
		(SELECT COUNT(*) FROM ${delegated.writeIdempotency}) AS issues,
		(SELECT COUNT(*) FROM ${delegated.outcome} WHERE kind='receipt') AS outcomes,
		(SELECT COUNT(*) FROM ${delegated.outcome} WHERE kind='void') AS voids,
		(SELECT COUNT(*) FROM doc_receipt_v1) AS receipts,
		(SELECT COUNT(*) FROM ${delegated.decisionEvent}) AS decisions`;
	const tally = async () => {
		const row = await one(TALLY);
		return Object.fromEntries(TALLIED.map((key) => [key, Number(row[key])])) as Tally;
	};
	async function document({ tenantId = "tenant", parentId = "home" } = {}) {
		const id = crypto.randomUUID();
		await query(
			"INSERT INTO document(tenant_id,id,version,parent_id,title) VALUES (?,?,'1',?,'before')",
			[tenantId, id, parentId],
		);
		await storage.initializeDocument(tenantId, id);
		const { incarnation_id } = await one(
			`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`,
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
				document: await one("SELECT version, title FROM document WHERE id=?", [id]),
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
	const OUTCOME_INSERT = new RegExp(`INSERT INTO .*${delegated.outcome}`, "s");
	const revoked = async (run: AgentRunRef) =>
		(await one(`SELECT revoked_at FROM ${delegated.grant} WHERE id=?`, [run.runId])).revoked_at !==
		null;
	/** Gives a subject a member role on one document. */
	const addMember = (doc: Doc, subject: ResourceRef, role: "editor" | "blocked") =>
		query(
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id)
			 VALUES ('tenant',?,?,?,?,${storage.now},'user','alice')`,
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
	const setEligible = (subject: ResourceRef, eligible: boolean) =>
		query(
			"UPDATE identity_projection SET eligible=?,revision=revision+1 WHERE tenant_id='tenant' AND subject_type=? AND id=?",
			[eligible, subject.type, subject.id],
		);
	/** One attempt that fails before COMMIT, leaving a handle, one report and nothing durable. */
	const uncertain = async (
		run: Awaited<ReturnType<typeof bind>>["run"],
		invocationId: string,
		update: RunUpdate,
	) => {
		storage.failAt("before", OUTCOME_INSERT);
		const reported = errors.length;
		const failed = await run.update(invocationId, update);
		expect(failed).toEqual({ ok: false, code: "UNAVAILABLE", attemptHandle: expect.any(String) });
		if (!failed.attemptHandle) throw new Error("Missing handle");
		expect(errors.splice(reported)).toMatchObject([{ message: "injected connection failure" }]);
		return failed.attemptHandle;
	};
	/** The real port, recording every server-side token that passes through it. */
	const tokenRecorder = () => {
		const port = writes().agentRunAuthority();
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
	const insertJob = async (doc: Doc) => {
		const jobId = crypto.randomUUID();
		await query(
			"INSERT INTO agent_job(tenant_id,job_id,owner_type,owner_id,mandate) VALUES ('tenant',?,'user','alice',?)",
			[jobId, JSON.stringify(doc.mandate({ idempotencyKey: jobId }))],
		);
		return jobId;
	};
	const bindingsOf = (jobId: string) =>
		query(
			"SELECT tenant_id, audience, run_id, restore_epoch FROM agent_job_binding WHERE job_id=?",
			[jobId],
		);
	/** Commit the cancellation first, then stop the run the job is bound to, whatever its epoch. */
	const cancelJob = async (jobs: Runs, jobId: string) => {
		await query(
			"UPDATE agent_job SET cancelled_at = COALESCE(cancelled_at, ?) WHERE tenant_id='tenant' AND job_id=?",
			[new Date().toISOString(), jobId],
		);
		for (const row of await bindingsOf(jobId))
			expect(
				await jobs.stop(owner, {
					tenantId: String(row.tenant_id),
					audience: String(row.audience),
					runId: String(row.run_id),
					restoreEpoch: String(row.restore_epoch),
				}),
			).toEqual(STOPPED);
	};
	return {
		storage,
		errors,
		one,
		writes,
		makeRuns,
		runs,
		document,
		start,
		bind,
		revoked,
		addMember,
		attemptScope,
		setEligible,
		uncertain,
		tokenRecorder,
		insertJob,
		bindingsOf,
		cancelJob,
		OUTCOME_INSERT,
		/** Call after each test: a failing one must not leak its clock or its errors. */
		reset() {
			control.clock = Date.now;
			errors.length = 0;
		},
	};
}
export type AgentRunFixture<Tx, Receipt extends { readonly receiptId: string }> = ReturnType<
	typeof createAgentRunFixture<Tx, Receipt>
>;

/** The lifecycle and the isolation of runs, without injected faults. Every driver runs these. */
export function agentRunLifecycleScenarios<Tx, Receipt extends { readonly receiptId: string }>(
	fixture: AgentRunFixture<Tx, Receipt>,
) {
	const { storage, errors, runs, document, start, bind, addMember } = fixture;
	const { query, tables } = storage;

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
		await query(`UPDATE ${tables.owner} SET subject_id=? WHERE resource_id=?`, [bob.id, doc.id]);
		expect(await run.check({ resource: doc.resource, permission: "document:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(await run.update("turn-1", doc.update())).toMatchObject({ ok: false, code: "REFUSED" });
		expect(await doc.counts()).toEqual(state({ decisions: 1 }));
	}, 60_000);
}

/** Faults, epochs, replacement, storage isolation and the binding recipe. */
export function agentRunScenarios<Tx, Receipt extends { readonly receiptId: string }>(
	fixture: AgentRunFixture<Tx, Receipt>,
) {
	const {
		storage,
		errors,
		one,
		writes,
		makeRuns,
		runs,
		document,
		start,
		bind,
		revoked,
		addMember,
		attemptScope,
		setEligible,
		uncertain,
		tokenRecorder,
		insertJob,
		bindingsOf,
		cancelJob,
		OUTCOME_INSERT,
	} = fixture;
	const { query, tables, delegationTables: delegated } = storage;
	type Doc = Awaited<ReturnType<typeof document>>;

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
		storage.failAt("after", /^COMMIT$/);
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
			authority: storage
				.createAuthority({
					resolveAnchor: async (tx, tenantId, ref) =>
						ref.type === "folder" ? undefined : storage.resolveAnchor(tx, tenantId, ref),
				})
				.agentRunAuthority(),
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
		storage.statements.count = 0;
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
		expect(storage.statements.count).toBe(0);
		expect(errors).toEqual([]);
	});

	test("a lost COMMIT acknowledgement recovers the committed receipt", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		storage.loseCommitAfter(OUTCOME_INSERT);
		const lost = await run.update("turn-1", doc.update());
		expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		if (!lost.attemptHandle) throw new Error("Missing handle");
		expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toMatchObject({
			status: "receipt",
		});
		expect(await doc.counts()).toEqual(state(EDITED));
		expect(errors.splice(0)).toMatchObject([{ name: storage.commitOutcomeUnknown }]);
	}, 60_000);

	test("internal failures are reported once, and expected outcomes and secrets never", async () => {
		const doc = await document();
		const ref = await start(doc);
		const recorder = tokenRecorder();
		const bound = await recorder.runs.bind({ ...ref, agent });
		if (!bound.ok) throw new Error(bound.code);
		const { run } = bound;
		storage.loseCommitAfter(OUTCOME_INSERT);
		const lost = await run.update("turn-1", doc.update());
		expect(lost).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		if (!lost.attemptHandle) throw new Error("Missing handle");
		expect(errors).toMatchObject([{ name: storage.commitOutcomeUnknown }]);
		// The database fails while the outcome is being read.
		storage.failAt("before", new RegExp(`SELECT .*${delegated.outcome}`, "s"));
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
				const directWriter = writes()
					.agentRunAuthority()
					.writer(
						attemptScope(ref, invocationId),
						makeReporter(() => {
							directCalls += 1;
						}),
					);
				storage.failAt("before", /^BEGIN/);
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
				storage.failAt("before", new RegExp(`SELECT .*${delegated.outcome}`, "s"));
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
		const port = writes().agentRunAuthority();
		let tenant = "tenant";
		const miswired = makeRuns({
			authority: { ...port, admitRestoreEpoch: () => port.admitRestoreEpoch(tenant) },
		});
		const bound = await miswired.bind({ ...ref, agent });
		if (!bound.ok) throw new Error(bound.code);
		tenant = "tenant-2";
		storage.statements.count = 0;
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
		expect(storage.statements.count).toBe(0);
		expect(await doc.counts()).toEqual(state());
	}, 60_000);

	test("a permission of another resource type is refused without a statement", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		storage.statements.count = 0;
		expect(await run.check({ resource: doc.resource, permission: "folder:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(storage.statements.count).toBe(0);
		expect(await doc.counts()).toEqual(state());
		expect(errors).toEqual([]);
	}, 60_000);

	test("the same grant ID in another tenant is a different grant", async () => {
		const doc = await document();
		const foreign = await document({ tenantId: "tenant-2" });
		const { ref } = await bind(doc);
		const other = await start(doc, { idempotencyKey: `other-${doc.id}` });
		await storage.copyGrant(ref.runId);
		const copies = async () =>
			(
				await query(
					`SELECT tenant_id, revoked_at FROM ${delegated.grant} WHERE id=? ORDER BY tenant_id`,
					[ref.runId],
				)
			).map((row) => ({ tenant_id: row.tenant_id, revoked: row.revoked_at !== null }));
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
		await query(`UPDATE ${tables.owner} SET incarnation_id=? WHERE resource_id=?`, [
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
			`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`,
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
		control.epoch = { name: "epoch-2", sequence: "2" };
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
				authority: storage.createAuthority({ authorityEpoch: "epoch-2" }).agentRunAuthority(),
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
			control.epoch = { name: "epoch-1", sequence: "1" };
		}
	}, 60_000);

	describe("storage isolation", () => {
		/** Never derived for any run. */
		const UNUSED = `agrun.v1.${"a".repeat(128)}`;
		const lookup = (idempotencyKey: string) => storage.lookupReceipt(writes(), idempotencyKey);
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
				"SELECT idempotency_key FROM doc_receipt_v1 WHERE CAST(metadata AS TEXT) LIKE '%' || ? || '%'",
				[doc.id],
			);
			expect(key).toMatch(/^agrun\.v1\.[0-9a-f]{128}$/);
			const before = await doc.counts();
			const writer = storage.createAuthority({ managedMove: true }).forScope(agentContext);
			const options = {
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
					"delegated withManagedUpdate": () => writer.withManagedUpdate(update, options),
					"delegated withManagedUpdates": () => writer.withManagedUpdates(updates, options),
					"delegated withManagedDelete": () => writer.withManagedDelete(removal, options),
					"delegated withManagedMove": () => writer.withManagedMove(move, options),
					"delegated withAuthorizedTransaction": () =>
						writer.withAuthorizedTransaction(callback, options, async () => ({})),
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
			storage.statements.count = 0;
			const unused = calls(UNUSED);
			for (const [name, call] of Object.entries(calls(String(key)))) {
				const taken = await rejection(call);
				expect([name, taken]).toEqual([name, expect.any(TypeError)]);
				// Whether the key exists makes no difference to the answer.
				expect([name, String(await rejection(unused[name] as () => unknown))]).toEqual([
					name,
					String(taken),
				]);
			}
			expect(storage.statements.count).toBe(0);
			expect(await doc.counts()).toEqual(before);
		}, 60_000);

		test("the shorter form stays an ordinary application key", async () => {
			const doc = await document();
			await addMember(doc, agent, "editor");
			const idempotencyKey = `agrun.v1.${doc.id.replaceAll("-", "").repeat(2)}`;
			expect(idempotencyKey).toMatch(/^agrun\.v1\.[0-9a-f]{64}$/);
			const writer = writes().forScope(agentContext);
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
			const authority = writes().agentRunAuthority();
			const generic = writes().forScope(agentContext);
			const dispatch = writes().delegatedDispatchOptions();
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
					expect(
						await storage.resolveOverHttp(dispatch, { attemptHandle: token, intent }, (error) =>
							errors.push(error),
						),
					).toEqual({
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
			const writer = writes().forScope(agentContext);
			storage.statements.count = 0;
			expect(
				await rejection(() =>
					writer.withManagedUpdate({ ...doc.update(1, "direct"), idempotencyKey }),
				),
			).toBeInstanceOf(TypeError);
			expect(storage.statements.count).toBe(0);
			expect(await doc.counts()).toEqual(state());
			expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
			expect(
				await query("SELECT 1 FROM doc_receipt_v1 WHERE idempotency_key=?", [idempotencyKey]),
			).toHaveLength(1);
			expect(await doc.counts()).toEqual(state(EDITED));
			expect(errors).toEqual([]);
		}, 60_000);
	});

	describe("the binding recipe", () => {
		test("accepts replays and refuses an unknown job", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const jobs = makeRuns({ recordBinding: storage.recordBinding });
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
			await query("UPDATE agent_job SET owner_id='bob' WHERE job_id=?", [foreign]);
			expect(await jobs.start(owner, stray.mandate({ idempotencyKey: foreign }))).toEqual({
				ok: false,
				code: "CONFLICT",
			});
			expect(await bindingsOf(foreign)).toEqual([]);
			expect(await stray.counts()).toEqual(state({ grants: 0, issues: 0 }));
			expect(errors).toEqual([]);
		}, 60_000);

		test("rolls back with the grant when the lease ends while it runs", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			let recorded: readonly unknown[] = [];
			const jobs = makeRuns({
				recordBinding: async (tx, binding) => {
					await storage.recordBinding(tx, binding);
					recorded = await storage.queryIn(
						tx,
						"SELECT run_id FROM agent_job_binding WHERE job_id=?",
						[jobId],
					);
					control.clock = () => LEASE_END;
				},
			});
			expect(await jobs.start(owner, mandate)).toEqual({ ok: false, code: "UNAVAILABLE" });
			expect(recorded).toHaveLength(1);
			expect(await bindingsOf(jobId)).toEqual([]);
			expect(await doc.counts()).toEqual(state({ grants: 0, issues: 0 }));
			expect(errors).toEqual([]);
			control.clock = Date.now;
			expect(
				await makeRuns({ recordBinding: storage.recordBinding }).start(owner, mandate),
			).toMatchObject({
				ok: true,
				code: "APPLIED",
			});
			expect(await bindingsOf(jobId)).toHaveLength(1);
		}, 60_000);

		test("keeps one run per job across a restore, and cancelling reaches both epochs", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			const before = await makeRuns({ recordBinding: storage.recordBinding }).start(owner, mandate);
			if (!before.ok) throw new Error(before.code);
			const bindings = await bindingsOf(jobId);
			control.epoch = { name: "epoch-2", sequence: "2" };
			try {
				const jobs = makeRuns({
					recordBinding: storage.recordBinding,
					authority: storage.createAuthority({ authorityEpoch: "epoch-2" }).agentRunAuthority(),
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
				control.epoch = { name: "epoch-1", sequence: "1" };
			}
		}, 60_000);
	});
}
