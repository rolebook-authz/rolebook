/**
 * Logic tests for mandate requests over the in-process stores. Locking, races and the managed edit
 * under an approved run are exercised on real databases in the adapters' suites.
 */
import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import { createAgentRunAttemptRuntime } from "../src/agent-run-attempt.js";
import { mandateRequestKey, startKey } from "../src/agent-run-key.js";
import {
	AgentRunBindingConflictError,
	createAgentRuns,
	type AgentRunAuthority,
	type AgentRunOperation,
	type VerifiedRun,
} from "../src/agent-runs.js";
import { generateListingCursorKey } from "../src/cursors.js";
import type { CheckFacts, IssueFacts } from "../src/delegated-dispatch.js";
import {
	createDelegationGrantService,
	type DelegationGrantSession,
} from "../src/delegated-grant-service.js";
import { createDelegationGrantModel } from "../src/delegated-grants.js";
import { createDelegationFactRegistry } from "../src/delegation-fact-registry.js";
import {
	createMandateRequests,
	createMemoryMandateRequestStore,
	type AgentNextAction,
	type FailedAction,
	type MandateRequestBinding,
	type MandateRequestRow,
	type MandateRequestSession,
	type MandateRequestsOptions,
	type ProposedMandate,
	type RequestDecision,
} from "../src/mandate-requests.js";
import { createMemoryDelegationGrantStore } from "../src/memory-grant-store.js";
import { strictDelegatedCheck } from "../src/strict-delegated-check.js";
import type { TenantContext } from "../src/types.js";

const T0 = 1_800_000_000_000;
const RUN_TTL = 60_000;
const REQUEST_TTL = 20_000;
const AUDIENCE = "docs-api";
const EPOCH = "epoch-1";
const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const agent = { type: "agent", id: "writer" } as const;
const owner: TenantContext = { tenantId: "t1", actor: alice };
const doc = (id: string): ResourceRef => ({ type: "doc", id });
const REFUSED = { ok: false, code: "REFUSED" } as const;
const CONFLICT = { ok: false, code: "CONFLICT" } as const;
const UNAVAILABLE = { ok: false, code: "UNAVAILABLE" } as const;
const INVALID = { ok: false, code: "INVALID_REQUEST" } as const;

const policy = definePolicy({
	version: "requests-v1",
	resources: { space: { actions: ["read"] }, doc: { actions: ["read", "edit", "publish"] } },
	roles: {
		editor: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:edit" },
			],
		},
		viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
		blocked: {
			scope: "doc",
			rules: [
				{ effect: "deny", permission: "doc:read" },
				{ effect: "deny", permission: "doc:edit" },
			],
		},
		regional: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:edit" },
				{
					effect: "allow",
					permission: "doc:read",
					where: { fact: "context.durable.region", operator: "equals", value: "eu" },
				},
			],
		},
	},
});
const READ: AgentRunOperation = {
	profile: "check",
	permission: "doc:read",
	fields: { resourceWide: true },
};
const edit = (...exact: string[]): AgentRunOperation => ({
	profile: "managed.update",
	permission: "doc:edit",
	fields: { resourceWide: false, exact },
});
const service = createDelegationGrantService({
	receivingAudience: AUDIENCE,
	registry: createDelegationFactRegistry({
		version: "requests",
		entries: [{ prefix: "context.durable.region", class: "durableContext", loader: "region" }],
	}),
	model: createDelegationGrantModel({
		delegableOperations: [
			{ profile: "check", permission: "doc:read" },
			{ profile: "managed.update", permission: "doc:edit" },
			{ profile: "managed.update", permission: "doc:publish" },
		],
	}),
});

type Tx = DelegationGrantSession;
type Options = MandateRequestsOptions<Tx, never>;
interface Doc {
	incarnation: string;
	/** The role each user holds on the document. */
	roles: Record<string, string>;
}

function harness() {
	const state = {
		now: T0,
		leaseEnd: T0 + 10_000_000,
		epoch: EPOCH,
		ineligible: new Set<string>(),
		docs: {
			"t1/open": { incarnation: "inc-open", roles: { alice: "editor", bob: "editor" } },
			"t1/other": { incarnation: "inc-other", roles: { alice: "editor" } },
			"t1/viewed": { incarnation: "inc-viewed", roles: { alice: "viewer" } },
			"t1/denied": { incarnation: "inc-denied", roles: { alice: "blocked" } },
			"t1/private": { incarnation: "inc-private", roles: {} },
			"t1/regional": { incarnation: "inc-regional", roles: { alice: "regional" } },
			"t2/foreign": { incarnation: "inc-foreign", roles: { alice: "editor" } },
		} as Record<string, Doc>,
		check: {} as Partial<CheckFacts>,
		issue: {} as Partial<IssueFacts>,
		/** What the facade asked of the authority, in order. */
		calls: [] as string[],
		errors: [] as unknown[],
		/** Rewrites every row the facade reads. */
		tamper: undefined as ((row: MandateRequestRow) => unknown) | undefined,
		session: {} as Partial<MandateRequestSession>,
	};
	const grantStore = createMemoryDelegationGrantStore(() => state.now);
	const requestStore = createMemoryMandateRequestStore();
	const runtime = createAgentRunAttemptRuntime({
		key: generateListingCursorKey(),
		source: {
			async admitLease({ authority }) {
				return {
					authority,
					epochSequence: "1",
					generation: "1",
					restoreEpoch: state.epoch,
					observedAtMs: 0,
					expiresAtMs: state.leaseEnd,
				};
			},
		},
		now: () => state.now,
		application: "tests",
		environment: "unit",
		authoritySet: "sharing",
	});
	const transaction = <T>(work: (tx: Tx) => Promise<T>) => grantStore.transaction(work);
	const grantSession = async (tx: Tx) => tx;
	const facts = (tenantId: string) => ({
		policy,
		eligible: async (subjects: readonly ResourceRef[]) =>
			subjects.every(({ id }) => !state.ineligible.has(id)),
		resolveAnchor: async (ref: ResourceRef) => {
			const found = state.docs[`${tenantId}/${ref.id}`];
			return found && { incarnationId: found.incarnation };
		},
	});
	const authority: AgentRunAuthority<Tx, never> = {
		resourceType: "doc",
		authorityEpoch: EPOCH,
		admitRestoreEpoch: runtime.admitRestoreEpoch,
		sealAttempt: runtime.sealAttempt,
		openAttempt: runtime.openAttempt,
		writer() {
			throw new Error("Mandate requests never write");
		},
		dispatch: {
			service,
			adapter: { checkDelegatedStrict: strictDelegatedCheck(transaction, grantSession) },
			transaction,
			grantSession,
			async lockResource(_tx, { tenantId }, ref) {
				state.calls.push(`lock ${tenantId}/${ref.id}`);
			},
			async loadIssue(_tx, { tenantId }) {
				state.calls.push("identity");
				return { ...facts(tenantId), ...state.issue };
			},
			loadPolicy: async () => policy,
			async loadCheck(_tx, { tenantId, actor }, ref) {
				state.calls.push(`target ${tenantId}/${ref.id}`);
				const found = state.docs[`${tenantId}/${ref.id}`];
				if (!found || state.ineligible.has(actor.id)) return undefined;
				return {
					...facts(tenantId),
					resource: trustedResource(ref, [], {}),
					incarnationId: found.incarnation,
					ancestry: [],
					loadDurableContext: async () => ({ durable: { region: "us" } }),
					loadPartyBinding: async (party) => {
						const role = found.roles[party.id];
						return {
							subject: party,
							assignments: role
								? [{ subject: party, role, scope: { resource: ref, appliesTo: "self" as const } }]
								: [],
						};
					},
					...state.check,
				};
			},
			protectedWriter() {
				throw new Error("Mandate requests never write");
			},
		},
	};
	const runs = createAgentRuns<Tx, VerifiedRun, never>({
		authority,
		verifyRun: (run) => run,
		maxRunTtlMs: RUN_TTL,
	});
	const build = (over: Partial<Options> = {}) =>
		createMandateRequests<Tx, never>({
			authority,
			store: {
				async session(tx) {
					const requests = await requestStore.session(tx);
					const seen = (row: MandateRequestRow | undefined) =>
						(row && state.tamper ? state.tamper(row) : row) as MandateRequestRow | undefined;
					return {
						...requests,
						read: async (tenant, id) => seen(await requests.read(tenant, id)),
						lock: async (tenant, id) => seen(await requests.lock(tenant, id)),
						findByKey: async (scope, key) => seen(await requests.findByKey(scope, key)),
						listPending: async (query) =>
							(await requests.listPending(query)).map((row) => seen(row) as MandateRequestRow),
						...state.session,
					};
				},
			},
			catalog: {
				operations: [READ, edit("title", "body")],
				anchors: ["self"],
				maxRunTtlMs: RUN_TTL,
			},
			requestTtlMs: REQUEST_TTL,
			maxPendingPerRun: 3,
			onInternalError: (error) => state.errors.push(error),
			...over,
		});
	const requests = build();
	let keys = 0;
	const key = () => {
		keys += 1;
		return `key-${keys}`;
	};
	const start = async (context = owner, over: { ttl?: number; agent?: ResourceRef } = {}) => {
		const delegate = over.agent ?? agent;
		const target = context.tenantId === "t1" ? "open" : "foreign";
		const result = await runs.start(context, {
			agent: delegate,
			anchor: {
				resource: doc(target),
				incarnationId: `inc-${target}`,
				appliesTo: "self",
			},
			operations: [READ],
			expiresAt: state.now + (over.ttl ?? RUN_TTL),
			idempotencyKey: key(),
		});
		if (!result.ok) throw new Error(result.code);
		return { ...result.run, agent: delegate };
	};
	const proposal = (id = "other", over: Partial<ProposedMandate> = {}): ProposedMandate => ({
		anchor: { resource: doc(id), appliesTo: "self" },
		operations: [READ, edit("title")],
		expiresAt: T0 + 50_000,
		...over,
	});
	const submit = async (run: VerifiedRun, value = proposal()) => {
		const ack = await requests.submit(run, value, key());
		if (!ack.ok) throw new Error(ack.code);
		return ack.requestId;
	};
	const row = (requestId: string, tenantId = "t1") =>
		grantStore.transaction(async (tx) =>
			(await requestStore.session(tx)).read(tenantId, requestId),
		);
	const grants = async (tenantId = "t1") => {
		const issued = grantStore.auditEvents().filter((event) => event.kind === "grant.issued");
		return issued.filter((event) => event.tenantId === tenantId).length;
	};
	const grant = (run: { tenantId: string; runId: string }) =>
		grantStore.transaction((tx) => tx.readGrant(run.tenantId, run.runId));
	return {
		state,
		authority,
		build,
		requests,
		runs,
		start,
		proposal,
		submit,
		row,
		grants,
		grant,
		key,
	};
}
type Harness = ReturnType<typeof harness>;
const approve = async (h: Harness, requestId: string) => {
	const decided = await h.requests.decide(owner, requestId, "issue");
	if (!decided.ok || decided.decision !== "issue") throw new Error(inspect(decided));
	return decided;
};

describe("nextAction", () => {
	const failed = (over: Partial<FailedAction> = {}): FailedAction => ({
		code: "REFUSED",
		profile: "managed.update",
		permission: "doc:edit",
		fields: ["title"],
		attempt: 1,
		...over,
	});

	test("depends only on the catalog class, the public code and the attempt", async () => {
		const h = harness();
		const run = await h.start();
		const advice: [Partial<FailedAction>, AgentNextAction][] = [
			[{}, "request_mandate"],
			[{ attempt: 9 }, "request_mandate"],
			[{ fields: ["title", "body"] }, "request_mandate"],
			[{ fields: ["title", "secret"] }, "stop"],
			[{ permission: "doc:publish" }, "stop"],
			[{ profile: "check" }, "stop"],
			[{ code: "CONFLICT" }, "stop"],
			[{ code: "INVALID_REQUEST" }, "stop"],
			[{ code: "OUTCOME_VOID" }, "stop"],
			[{ code: "UNAVAILABLE" }, "retry_later"],
			[{ code: "UNAVAILABLE", attempt: 3 }, "retry_later"],
			[{ code: "UNAVAILABLE", attempt: 4 }, "stop"],
			[{ code: "other" as never }, "stop"],
			[{ attempt: 0 }, "stop"],
			[{ fields: [] }, "stop"],
			[{ reason: "deny rule 7" } as never, "stop"],
		];
		for (const [over, expected] of advice)
			expect([over, h.requests.nextAction(run, failed(over))]).toEqual([over, expected]);
		const whole = {
			code: "REFUSED",
			profile: "check",
			permission: "doc:read",
			attempt: 1,
		} as const;
		expect(h.requests.nextAction(run, whole)).toBe("request_mandate");
		// A stopped run is a private refusal reason too: the advice stays the same.
		await h.runs.stop(owner, { ...run, agent: undefined } as never);
		expect(h.requests.nextAction(run, failed())).toBe("request_mandate");
	});

	test("answers stop for malformed input, before it looks at the code or the catalog", async () => {
		const h = harness();
		const run = await h.start();
		const malformed: Record<string, unknown>[] = [
			{ code: 1 },
			{ profile: undefined },
			{ profile: ["managed.update"] },
			{ profile: "managed.delete" },
			{ permission: 7 },
			{ permission: "doc:*" },
			{ permission: "" },
			{ permission: { toString: () => "doc:edit" } },
			{ fields: "title" },
			{ fields: [1] },
			{ fields: ["title", null] },
			{ fields: ["*"] },
			{ attempt: "1" },
		];
		for (const over of malformed)
			for (const code of ["REFUSED", "UNAVAILABLE"] as const) {
				const value = { ...failed({ code }), ...over } as FailedAction;
				expect([over, h.requests.nextAction(run, value)]).toEqual([over, "stop"]);
			}
	});

	test("answers stop for a run of another service or epoch, and never retries when told so", async () => {
		const h = harness();
		const run = await h.start();
		expect(h.requests.nextAction({ ...run, audience: "other" }, failed())).toBe("stop");
		expect(h.requests.nextAction({ ...run, restoreEpoch: "epoch-0" }, failed())).toBe("stop");
		expect(h.requests.nextAction(undefined as never, failed())).toBe("stop");
		const never = h.build({ maxRetries: 0 });
		expect(never.nextAction(run, failed({ code: "UNAVAILABLE" }))).toBe("stop");
	});
});

describe("submit", () => {
	test("acknowledges an existing, missing, foreign, denied and invisible target alike", async () => {
		const h = harness();
		const run = await h.start();
		const requests = h.build({ maxPendingPerRun: 10 });
		for (const target of ["open", "other", "viewed", "denied", "private", "missing", "foreign"]) {
			const ack = await requests.submit(run, h.proposal(target), `for-${target}`);
			expect(ack).toEqual({
				ok: true,
				code: "APPLIED",
				requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
				expiresAt: T0 + REQUEST_TTL,
			});
		}
		expect(h.state.errors).toEqual([]);
	});

	test("derives every party from the run and stores the canonical proposal", async () => {
		const h = harness();
		const run = await h.start();
		const requestId = await h.submit(run);
		expect(await h.row(requestId)).toEqual({
			tenantId: "t1",
			requestId,
			audience: AUDIENCE,
			restoreEpoch: EPOCH,
			resourceType: "doc",
			originRunId: run.runId,
			ownerType: "user",
			ownerId: "alice",
			agentType: "agent",
			agentId: "writer",
			idempotencyKey: expect.any(String),
			proposal: expect.any(String),
			proposalDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
			anchorIncarnation: "inc-other",
			state: "pending",
			grantId: null,
			createdAt: T0,
			expiresAt: T0 + REQUEST_TTL,
			decidedAt: null,
		});
		expect((await h.row(await h.submit(run, h.proposal("missing"))))?.anchorIncarnation).toBeNull();
	});

	test("replays the same proposal under one key and refuses a different one", async () => {
		const h = harness();
		const run = await h.start();
		const first = await h.requests.submit(run, h.proposal(), "one");
		if (!first.ok) throw new Error(first.code);
		const again = { ...first, code: "ALREADY_APPLIED" } as const;
		const reordered = h.proposal("other", { operations: [edit("title"), READ] });
		expect(await h.requests.submit(run, reordered, "one")).toEqual(again);
		expect(await h.requests.submit(run, h.proposal("missing"), "one")).toEqual(CONFLICT);
		expect(
			await h.requests.submit(run, h.proposal("other", { operations: [READ] }), "one"),
		).toEqual(CONFLICT);
		// The answer does not change when the owner decides, or when the request lapses.
		await h.requests.decide(owner, first.requestId, "reject");
		expect(await h.requests.submit(run, h.proposal(), "one")).toEqual(again);
		h.state.now = T0 + 55_000;
		expect(await h.requests.submit(run, h.proposal(), "one")).toEqual(again);
		// Another run's key is its own.
		const other = await h.start();
		h.state.now = T0;
		expect(await h.requests.submit(other, h.proposal("missing"), "one")).toMatchObject({
			code: "APPLIED",
		});
	});

	test("refuses what the catalog does not list, whatever the target", async () => {
		const h = harness();
		const run = await h.start();
		const outside: Partial<ProposedMandate>[] = [
			{ operations: [edit("secret")] },
			{ operations: [edit("title", "secret")] },
			{ operations: [{ ...edit("title"), permission: "doc:publish" }] },
			{ operations: [{ ...READ, fields: { resourceWide: true, exact: ["title"] } }] },
			{ anchor: { resource: doc("other"), appliesTo: "descendants" } },
			{ expiresAt: T0 },
			{ expiresAt: T0 + RUN_TTL + 1 },
		];
		for (const over of outside)
			for (const target of ["other", "missing"]) {
				const value = h.proposal(target, over);
				const anchor = { ...value.anchor, resource: doc(target) };
				expect(await h.requests.submit(run, { ...value, anchor }, h.key())).toEqual(REFUSED);
			}
		const space = { resource: { type: "space", id: "s1" }, appliesTo: "self" } as const;
		const spaced = { anchor: space, operations: [{ ...READ, permission: "space:read" }] };
		expect(await h.requests.submit(run, h.proposal("x", spaced), h.key())).toEqual(REFUSED);
	});

	test("rejects malformed input before any database access", async () => {
		const h = harness();
		const run = await h.start();
		const good = h.proposal();
		const bad: unknown[] = [
			undefined,
			{ ...good, note: "please approve" },
			{ ...good, agent },
			{ ...good, anchor: { ...good.anchor, incarnationId: "inc-other" } },
			{ ...good, operations: [] },
			{ ...good, operations: [edit()] },
			{ ...good, operations: [{ ...READ, permission: "doc:*" }] },
			{ ...good, expiresAt: "soon" },
		];
		for (const value of bad)
			expect(await h.requests.submit(run, value as ProposedMandate, h.key())).toEqual(INVALID);
		expect(await h.requests.submit(run, good, "")).toEqual(INVALID);
		expect(await h.requests.submit({ ...run, owner } as never, good, "k")).toEqual(INVALID);
	});

	test("a run or a request that cannot be filed loads no target", async () => {
		const h = harness();
		const run = await h.start();
		const short = await h.start(owner, { ttl: 10 });
		const { agent: _agent, ...ref } = await h.start();
		await h.runs.stop(owner, ref);
		h.state.now = T0 + 10;
		h.state.calls.length = 0;
		const refused: [VerifiedRun, ProposedMandate][] = [
			[{ ...ref, agent }, h.proposal()],
			[short, h.proposal()],
			[run, h.proposal("other", { expiresAt: T0 + 10 })],
			[run, h.proposal("other", { expiresAt: T0 + 10 + RUN_TTL + 1 })],
		];
		for (const [from, value] of refused)
			expect(await h.requests.submit(from, value, h.key())).toEqual(REFUSED);
		expect(h.state.calls).toEqual([]);
		await h.submit(run);
		expect(h.state.calls).toEqual(["target t1/other"]);
	});

	test("a submission stored first by a concurrent one is acknowledged, or tried again", async () => {
		const h = harness();
		const run = await h.start();
		const first = await h.requests.submit(run, h.proposal(), "one");
		if (!first.ok) throw new Error(first.code);
		const stored = await h.row(first.requestId);
		/** The key looks free at first. The insert finds it taken, and then `winner` is visible. */
		const race = (winner: MandateRequestRow | undefined) => {
			let reads = 0;
			h.state.session = {
				findByKey: async () => {
					reads += 1;
					return reads === 1 ? undefined : winner;
				},
				insert: async () => false,
			};
		};
		race(stored);
		expect(await h.requests.submit(run, h.proposal(), "one")).toEqual({
			...first,
			code: "ALREADY_APPLIED",
		});
		race(stored);
		expect(await h.requests.submit(run, h.proposal("viewed"), "one")).toEqual(CONFLICT);
		expect(h.state.errors).toEqual([]);
		race(undefined);
		expect(await h.requests.submit(run, h.proposal(), "one")).toEqual(UNAVAILABLE);
		// The code that the PostgreSQL adapter retries in a new snapshot.
		expect(h.state.errors).toMatchObject([{ code: "40001" }]);
	});

	test("caps the undecided requests of one run", async () => {
		const h = harness();
		const run = await h.start();
		const ids = [await h.submit(run), await h.submit(run), await h.submit(run)];
		expect(await h.requests.submit(run, h.proposal(), "extra")).toEqual(REFUSED);
		// Another run of the same agent has its own allowance.
		await h.submit(await h.start());
		await h.requests.cancel(run, ids[0] as string);
		await h.submit(run);
		expect(await h.requests.submit(run, h.proposal(), "extra")).toEqual(REFUSED);
		h.state.now = T0 + REQUEST_TTL;
		await h.submit(run);
	});

	test("refuses a run that is stopped, expired, copied or of another service", async () => {
		const h = harness();
		const run = await h.start();
		const { agent: _agent, ...ref } = run;
		const attempt = (value: VerifiedRun) => h.requests.submit(value, h.proposal(), h.key());
		expect(await attempt({ ...run, agent: { type: "agent", id: "other" } })).toEqual(REFUSED);
		expect(await attempt({ ...run, tenantId: "t2" })).toEqual(REFUSED);
		expect(await attempt({ ...run, runId: "unknown" })).toEqual(REFUSED);
		expect(await attempt({ ...run, audience: "other" })).toEqual(REFUSED);
		expect(await attempt({ ...run, restoreEpoch: "epoch-0" })).toEqual(UNAVAILABLE);
		const short = await h.start(owner, { ttl: 10 });
		h.state.now = T0 + 10;
		expect(await attempt(short)).toEqual(REFUSED);
		await h.runs.stop(owner, ref);
		expect(await attempt(run)).toEqual(REFUSED);
	});
});

describe("list and review", () => {
	test("list pages the owner's pending requests without naming a target", async () => {
		const h = harness();
		const run = await h.start();
		const ids = [await h.submit(run), await h.submit(run, h.proposal("private"))].sort();
		const bobs = await h.submit(await h.start({ tenantId: "t1", actor: bob }));
		const foreign = await h.submit(await h.start({ tenantId: "t2", actor: alice }));
		const [first, second] = ids as [string, string];
		const entry = (requestId: string) => ({
			requestId,
			agent,
			originRunId: run.runId,
			requestedAt: T0,
			expiresAt: T0 + REQUEST_TTL,
		});
		expect(await h.requests.list(owner)).toEqual({
			ok: true,
			requests: [entry(first), entry(second)],
		});
		expect(await h.requests.list(owner, { limit: 1 })).toEqual({
			ok: true,
			requests: [entry(first)],
			nextAfter: first,
		});
		expect(await h.requests.list(owner, { limit: 1, after: first })).toEqual({
			ok: true,
			requests: [entry(second)],
		});
		expect(await h.requests.list({ tenantId: "t1", actor: bob })).toMatchObject({
			requests: [{ requestId: bobs }],
		});
		expect(await h.requests.list({ tenantId: "t2", actor: alice })).toMatchObject({
			requests: [{ requestId: foreign }],
		});
		expect(await h.requests.list({ tenantId: "t1", actor: agent })).toEqual({
			ok: true,
			requests: [],
		});
		for (const page of [{ limit: 0 }, { limit: 101 }, { after: "" }, { tenantId: "t2" }])
			expect(await h.requests.list(owner, page)).toEqual(INVALID);
		await h.requests.decide(owner, first, "reject");
		h.state.now = T0 + REQUEST_TTL - 1;
		expect(await h.requests.list(owner)).toMatchObject({ requests: [{ requestId: ids[1] }] });
		h.state.now = T0 + REQUEST_TTL;
		expect(await h.requests.list(owner)).toEqual({ ok: true, requests: [] });
		h.state.ineligible.add("alice");
		expect(await h.requests.list(owner)).toEqual(REFUSED);
	});

	test("list refuses a page that its store did not answer as asked", async () => {
		const h = harness();
		const run = await h.start();
		for (const _ of [1, 2]) await h.submit(run);
		const listed = await h.requests.list(owner);
		if (!listed.ok) throw new Error(listed.code);
		const [first, second] = await Promise.all(
			listed.requests.map(async ({ requestId }) => (await h.row(requestId)) as MandateRequestRow),
		);
		if (!first || !second) throw new Error("Two requests expected");
		const named = (requestId: string) => ({ ...first, requestId });
		const pages: [string, unknown[]][] = [
			["another tenant", [{ ...first, tenantId: "t2" }]],
			["another audience", [{ ...first, audience: "other" }]],
			[
				"another resource type",
				[{ ...first, resourceType: "space", proposal: first.proposal.replace('"doc"', '"space"') }],
			],
			["another owner", [{ ...first, ownerId: "bob" }]],
			["another epoch", [{ ...first, restoreEpoch: "epoch-0" }]],
			["a decided request", [{ ...first, state: "rejected", decidedAt: T0 }]],
			["a lapsed request", [{ ...first, createdAt: T0 - 2, expiresAt: T0 }]],
			["an unreadable request", [{ ...first, proposal: "{}" }]],
			["no row", [undefined]],
			["descending IDs", [second, first]],
			["a repeated ID", [first, first]],
			// U+FF61 sorts before U+1F600 in UTF-8 and after it in UTF-16 code units.
			["code-unit order", [named("\u{1F600}"), named("\uFF61")]],
		];
		for (const [name, rows] of pages) {
			h.state.session = { listPending: async () => rows as MandateRequestRow[] };
			h.state.errors.length = 0;
			expect([name, await h.requests.list(owner)]).toEqual([name, UNAVAILABLE]);
			expect([name, h.state.errors.length]).toEqual([name, 1]);
		}
		h.state.errors.length = 0;
		h.state.session = { listPending: async () => [first] };
		expect(await h.requests.list(owner, { after: first.requestId })).toEqual(UNAVAILABLE);
		h.state.session = { listPending: async () => [named("\uFF61"), named("\u{1F600}")] };
		expect(await h.requests.list(owner)).toMatchObject({
			requests: [{ requestId: "\uFF61" }, { requestId: "\u{1F600}" }],
		});
	});

	test("review shows exactly the mandate that approval would issue", async () => {
		const h = harness();
		const run = await h.start();
		const requestId = await h.submit(run);
		const shown = await h.requests.review(owner, requestId);
		expect(shown).toEqual({
			ok: true,
			request: {
				requestId,
				agent,
				originRunId: run.runId,
				requestedAt: T0,
				expiresAt: T0 + REQUEST_TTL,
				mandate: {
					agent,
					anchor: { resource: doc("other"), incarnationId: "inc-other", appliesTo: "self" },
					operations: [{ ...READ, fields: { resourceWide: true, exact: [] } }, edit("title")],
					expiresAt: T0 + 50_000,
				},
			},
		});
		if (!shown.ok) throw new Error(shown.code);
		const { run: issued } = await approve(h, requestId);
		const stored = (await h.grant(issued)) as { readonly bounds: string };
		const { mandate } = shown.request;
		expect(stored).toMatchObject({
			rootSubjectId: "alice",
			delegateId: "writer",
			audience: AUDIENCE,
			expiresAt: mandate.expiresAt,
			maxOnwardHops: 0,
			revokedAt: null,
		});
		expect(JSON.parse(stored.bounds)).toMatchObject({
			operations: mandate.operations,
			anchors: [mandate.anchor],
		});
	});

	test("one refusal hides every reason, from the owner and from everyone else", async () => {
		const h = harness();
		const run = await h.start();
		const mine = await h.submit(run);
		const strangers: TenantContext[] = [
			{ tenantId: "t1", actor: bob },
			{ tenantId: "t1", actor: agent },
			{ tenantId: "t2", actor: alice },
		];
		for (const stranger of strangers) {
			expect(await h.requests.review(stranger, mine)).toEqual(REFUSED);
			expect(await h.requests.decide(stranger, mine, "issue")).toEqual(REFUSED);
			expect(await h.requests.decide(stranger, mine, "reject")).toEqual(REFUSED);
			expect(await h.requests.review(stranger, "unknown")).toEqual(REFUSED);
		}
		const requests = h.build({ maxPendingPerRun: 10 });
		for (const target of ["viewed", "denied", "private", "missing", "foreign"]) {
			const ack = await requests.submit(run, h.proposal(target), `for-${target}`);
			if (!ack.ok) throw new Error(ack.code);
			expect(await requests.review(owner, ack.requestId)).toEqual(REFUSED);
			expect(await requests.decide(owner, ack.requestId, "issue")).toEqual(REFUSED);
			// The owner can still clear it from the queue.
			expect(await requests.decide(owner, ack.requestId, "reject")).toMatchObject({ ok: true });
		}
		expect(await h.grants()).toBe(1);
		expect(h.state.errors).toEqual([]);
	});

	test("a settled or lapsed request says nothing about its target", async () => {
		const h = harness();
		const run = await h.start();
		const rejected = await h.submit(run);
		await h.requests.decide(owner, rejected, "reject");
		const lapsed = await h.submit(run);
		h.state.now = T0 + REQUEST_TTL;
		const probe = async () => [
			await h.requests.review(owner, rejected),
			await h.requests.review(owner, lapsed),
			await h.requests.decide(owner, rejected, "issue"),
			await h.requests.decide(owner, lapsed, "issue"),
		];
		const visible = await probe();
		(h.state.docs["t1/other"] as Doc).roles = {};
		const hidden = await probe();
		delete h.state.docs["t1/other"];
		const gone = await probe();
		expect(visible).toEqual([CONFLICT, CONFLICT, CONFLICT, CONFLICT]);
		expect(hidden).toEqual(visible);
		expect(gone).toEqual(visible);
		// Deciding is settled under the owner's identity alone; only a pending decision loads it.
		expect(new Set(h.state.calls.slice(-4))).toEqual(new Set(["identity"]));
	});

	test("review answers what an approval would, for the agent, the catalog and the grant model", async () => {
		const h = harness();
		const run = await h.start();
		const requestId = await h.submit(run);
		const both = async (requests = h.requests, id = requestId) => [
			await requests.review(owner, id),
			await requests.decide(owner, id, "issue"),
		];
		h.state.ineligible.add("writer");
		expect(await both()).toEqual([REFUSED, REFUSED]);
		h.state.ineligible.clear();
		const shorter = h.build({
			catalog: { operations: [READ, edit("title")], anchors: ["self"], maxRunTtlMs: 1_000 },
		});
		expect(await both(shorter)).toEqual([REFUSED, REFUSED]);
		// The catalog may name an operation that the grant model does not delegate.
		const checked = { ...READ, permission: "doc:edit" };
		const wider = h.build({
			catalog: { operations: [checked], anchors: ["self"], maxRunTtlMs: RUN_TTL },
		});
		const ack = await wider.submit(run, h.proposal("other", { operations: [checked] }), "wider");
		if (!ack.ok) throw new Error(ack.code);
		expect(await both(wider, ack.requestId)).toEqual([REFUSED, REFUSED]);
		h.state.issue = { eligible: async () => undefined as never };
		expect(await both()).toEqual([UNAVAILABLE, UNAVAILABLE]);
		h.state.issue = {};
		expect(await h.grants()).toBe(1);
		expect(await h.requests.review(owner, requestId)).toMatchObject({ ok: true });
		expect(await h.grants()).toBe(1);
		expect(h.state.errors).toEqual([]);
	});
});

describe("decide", () => {
	test("starts a new run and leaves the original as it was", async () => {
		const h = harness();
		const bindings: MandateRequestBinding[] = [];
		const requests = h.build({
			recordBinding: async (_tx, binding) => {
				bindings.push(binding);
			},
		});
		const run = await h.start();
		const before = await h.grant(run);
		const requestId = await h.submit(run);
		const issued = await requests.decide(owner, requestId, "issue");
		if (!issued.ok || issued.decision !== "issue") throw new Error(inspect(issued));
		expect(issued).toEqual({
			ok: true,
			decision: "issue",
			code: "APPLIED",
			agent,
			run: { tenantId: "t1", audience: AUDIENCE, runId: expect.any(String), restoreEpoch: EPOCH },
		});
		expect(issued.run.runId).not.toBe(run.runId);
		expect(await h.grant(run)).toEqual(before);
		expect(await h.row(requestId)).toMatchObject({
			state: "issued",
			grantId: issued.run.runId,
			decidedAt: T0,
		});
		const binding = { owner, requestId, originRunId: run.runId, agent, run: issued.run };
		expect(bindings).toEqual([binding]);
		// The new run binds like any other.
		expect(await h.runs.bind({ ...issued.run, agent })).toMatchObject({ ok: true });
		// Deciding again replays the same run and its binding, even past the run's lifetime.
		h.state.now = T0 + 100_000;
		expect(await requests.decide(owner, requestId, "issue")).toEqual({
			...issued,
			code: "ALREADY_APPLIED",
		});
		expect(bindings).toEqual([binding, binding]);
		expect(await requests.decide(owner, requestId, "reject")).toEqual(CONFLICT);
		expect(await h.grants()).toBe(2);
	});

	test("fences the target before the identities, and only to approve", async () => {
		const h = harness();
		const run = await h.start();
		const [approved, rejected] = [await h.submit(run), await h.submit(run)];
		h.state.calls.length = 0;
		await h.requests.review(owner, rejected);
		await h.requests.decide(owner, rejected, "reject");
		expect(h.state.calls).toEqual(["identity", "target t1/other", "identity"]);
		h.state.calls.length = 0;
		await approve(h, approved);
		expect(h.state.calls).toEqual(["lock t1/other", "identity", "target t1/other"]);
	});

	test("locks the target, then both identities, then the origin run, then the request", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const trace: string[] = [];
		const traced = <F extends IssueFacts>(facts: F): F => ({
			...facts,
			eligible: async (subjects: readonly ResourceRef[]) => {
				trace.push(`identities ${subjects.map(({ id }) => id).join(" ")}`);
				return facts.eligible(subjects);
			},
		});
		const { dispatch } = h.authority;
		const requests = h.build({
			authority: {
				...h.authority,
				dispatch: {
					...dispatch,
					async grantSession(tx) {
						const { lockGrants } = tx;
						tx.lockGrants = async (tenantId, ids, mode) => {
							trace.push(`grants ${mode}`);
							return lockGrants(tenantId, ids, mode);
						};
						return tx;
					},
					lockResource: async () => void trace.push("resource"),
					async loadIssue(tx, context) {
						trace.push("policy");
						return traced(await dispatch.loadIssue(tx, context));
					},
					async loadCheck(tx, context, ref) {
						trace.push("target");
						const facts = await dispatch.loadCheck(tx, context, ref);
						return facts && traced(facts);
					},
				},
			},
		});
		const row = (await h.row(requestId)) as MandateRequestRow;
		h.state.session = {
			lock: async () => {
				trace.push("request");
				return row;
			},
		};
		expect(await requests.decide(owner, requestId, "issue")).toMatchObject({ code: "APPLIED" });
		const identities = "identities alice writer";
		const order = ["resource", "policy", identities, "target", "grants share", "request"];
		// Issuing the grant asks about the same identities again, whose locks it then already holds.
		expect(trace).toEqual([...order, "identities alice", identities]);
	});

	test("an ineligible agent stops an approval before a grant is locked, but not a rejection", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		h.state.ineligible.add("writer");
		h.state.calls.length = 0;
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
		expect(h.state.calls).toEqual(["lock t1/other", "identity"]);
		expect(await h.requests.decide(owner, requestId, "reject")).toMatchObject({ code: "APPLIED" });
	});

	test("a rejected, cancelled or lapsed request never issues a grant", async () => {
		const h = harness();
		const run = await h.start();
		const rejected = await h.submit(run);
		const done = { ok: true, decision: "reject", code: "APPLIED" } as const;
		expect(await h.requests.decide(owner, rejected, "reject")).toEqual(done);
		expect(await h.requests.decide(owner, rejected, "reject")).toEqual({
			...done,
			code: "ALREADY_APPLIED",
		});
		const cancelled = await h.submit(run);
		expect(await h.requests.cancel(run, cancelled)).toEqual({ ok: true, code: "APPLIED" });
		const lapsed = await h.submit(run);
		h.state.now = T0 + REQUEST_TTL;
		for (const requestId of [rejected, cancelled, lapsed])
			expect(await h.requests.decide(owner, requestId, "issue")).toEqual(CONFLICT);
		for (const requestId of [cancelled, lapsed])
			expect(await h.requests.decide(owner, requestId, "reject")).toEqual(CONFLICT);
		expect(await h.grants()).toBe(1);
	});

	test("the last instant before a request lapses still decides it", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		h.state.now = T0 + REQUEST_TTL - 1;
		await approve(h, requestId);
	});

	test("checks the owner, the target and the origin run at the moment of approval", async () => {
		const other = (h: Harness, change: Partial<Doc>) =>
			Object.assign(h.state.docs["t1/other"] as Doc, change);
		const set = (h: Harness, change: Partial<Harness["state"]>) => Object.assign(h.state, change);
		const changes: [string, (h: Harness, run: VerifiedRun) => unknown, RequestDecision][] = [
			["access removed", (h) => other(h, { roles: {} }), REFUSED],
			["access reduced", (h) => other(h, { roles: { alice: "viewer" } }), REFUSED],
			["access denied", (h) => other(h, { roles: { alice: "blocked" } }), REFUSED],
			["target deleted", (h) => delete h.state.docs["t1/other"], REFUSED],
			["target recreated", (h) => other(h, { incarnation: "inc-new" }), REFUSED],
			["owner disabled", (h) => h.state.ineligible.add("alice"), REFUSED],
			[
				"issuance eligibility denied",
				(h) => set(h, { check: { eligible: async () => false } }),
				REFUSED,
			],
			["agent disabled", (h) => h.state.ineligible.add("writer"), REFUSED],
			["origin run stopped", (h, { agent: _agent, ...ref }) => h.runs.stop(owner, ref), REFUSED],
			["evidence expired", (h) => set(h, { check: { expiry: { earliest: T0 } } }), REFUSED],
			["restore epoch moved", (h) => set(h, { epoch: "epoch-2" }), UNAVAILABLE],
			["restore lease ended", (h) => set(h, { leaseEnd: T0 }), UNAVAILABLE],
			[
				"owner binding missing",
				(h) => set(h, { check: { loadPartyBinding: async () => undefined } }),
				UNAVAILABLE,
			],
		];
		for (const [name, change, expected] of changes) {
			const h = harness();
			const run = await h.start();
			const requestId = await h.submit(run);
			await change(h, run);
			const answer = await h.requests.decide(owner, requestId, "issue");
			expect([name, answer]).toEqual([name, expected]);
			expect([name, await h.grants()]).toEqual([name, 1]);
			expect([name, (await h.row(requestId))?.state]).toEqual([name, "pending"]);
		}
	});

	test("a short proposal lapsing during approval conflicts on the first attempt and retry", async () => {
		for (const delay of ["context", "party", "issuance", "binding"]) {
			const h = harness();
			const expiresAt = T0 + 5;
			const requestId = await h.submit(await h.start(), h.proposal("regional", { expiresAt }));
			const advance = (stage: string) => {
				if (stage === delay) h.state.now = expiresAt;
			};
			h.state.check = {
				async loadDurableContext() {
					advance("context");
					return { durable: { region: "eu" } };
				},
				async loadPartyBinding(subject) {
					advance("party");
					return {
						subject,
						assignments: [
							{
								subject,
								role: "regional",
								scope: { resource: doc("regional"), appliesTo: "self" },
							},
						],
					};
				},
				async eligible() {
					advance("issuance");
					return true;
				},
			};
			const requests = h.build({
				async recordBinding() {
					advance("binding");
				},
			});
			expect(await requests.decide(owner, requestId, "issue")).toEqual(CONFLICT);
			expect(h.state.now).toBe(expiresAt);
			expect(await requests.decide(owner, requestId, "issue")).toEqual(CONFLICT);
			expect(await h.grants()).toBe(1);
			expect((await h.row(requestId))?.state).toBe("pending");
		}
	});

	test("a short proposal lapsing during review conflicts on the first attempt and retry", async () => {
		for (const delay of ["context", "party", "preview"]) {
			const h = harness();
			const expiresAt = T0 + 5;
			const requestId = await h.submit(await h.start(), h.proposal("regional", { expiresAt }));
			const advance = (stage: string) => {
				if (stage === delay) h.state.now = expiresAt;
			};
			h.state.check = {
				expiry: { earliest: expiresAt },
				async loadDurableContext() {
					advance("context");
					return { durable: { region: "eu" } };
				},
				async loadPartyBinding(subject) {
					advance("party");
					return {
						subject,
						assignments: [
							{
								subject,
								role: "regional",
								scope: { resource: doc("regional"), appliesTo: "self" },
							},
						],
					};
				},
				async eligible() {
					advance("preview");
					return true;
				},
			};
			expect(await h.requests.review(owner, requestId)).toEqual(CONFLICT);
			expect(h.state.now).toBe(expiresAt);
			expect(await h.requests.review(owner, requestId)).toEqual(CONFLICT);
			expect((await h.row(requestId))?.state).toBe("pending");
		}

		const live = harness();
		const expiresAt = T0 + 50;
		const requestId = await live.submit(
			await live.start(),
			live.proposal("regional", { expiresAt }),
		);
		live.state.check = {
			expiry: { earliest: expiresAt },
			async loadDurableContext() {
				return { durable: { region: "eu" } };
			},
			async loadPartyBinding(subject) {
				return {
					subject,
					assignments: [
						{
							subject,
							role: "regional",
							scope: { resource: doc("regional"), appliesTo: "self" },
						},
					],
				};
			},
			async eligible() {
				return false;
			},
		};
		expect(await live.requests.review(owner, requestId)).toEqual(REFUSED);
		expect((await live.row(requestId))?.state).toBe("pending");
	});

	test("judges every deadline again when the transaction is sealed", async () => {
		const evidence = (earliest: number) => ({ expiry: { earliest } });
		const cases: [string, { ttl?: number; by: number }, (h: Harness) => void, RequestDecision][] = [
			["the request lapsed", { by: REQUEST_TTL }, () => {}, CONFLICT],
			[
				"the request and the evidence ended",
				{ by: REQUEST_TTL },
				(h) =>
					Object.assign(h.state, {
						check: evidence(T0 + REQUEST_TTL),
						issue: evidence(T0 + REQUEST_TTL),
					}),
				CONFLICT,
			],
			["the origin run ended", { ttl: 5_000, by: 5_000 }, () => {}, REFUSED],
			[
				"the owner's identity ended",
				{ by: 5 },
				(h) => Object.assign(h.state, { issue: evidence(T0 + 5) }),
				REFUSED,
			],
			[
				"the owner's access ended",
				{ by: 5 },
				(h) => Object.assign(h.state, { check: evidence(T0 + 5) }),
				REFUSED,
			],
			[
				"the restore lease ended",
				{ by: 5 },
				(h) => Object.assign(h.state, { leaseEnd: T0 + 5 }),
				UNAVAILABLE,
			],
		];
		for (const [name, { ttl, by }, change, expected] of cases) {
			for (const early of [1, 0]) {
				const h = harness();
				const requestId = await h.submit(await h.start(owner, ttl ? { ttl } : {}));
				change(h);
				const requests = h.build({
					async recordBinding() {
						h.state.now += by - early;
					},
				});
				const answer = await requests.decide(owner, requestId, "issue");
				if (early) {
					expect([name, answer]).toMatchObject([name, { ok: true, code: "APPLIED" }]);
					continue;
				}
				expect([name, answer]).toEqual([name, expected]);
				expect([name, await h.grants()]).toEqual([name, 1]);
				expect([name, await h.row(requestId)]).toMatchObject([
					name,
					{ state: "pending", grantId: null, decidedAt: null },
				]);
			}
		}
	});

	test("evidence that becomes unreadable during an approval is unavailable", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const expiry = { earliest: null as number | null };
		h.state.issue = { expiry };
		const requests = h.build({
			async recordBinding() {
				expiry.earliest = Number.NaN;
			},
		});
		expect(await requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		expect(await h.grants()).toBe(1);
	});

	test("an owner whose identity has ended can neither list, review nor reject", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const every = async () => [
			await h.requests.list(owner),
			await h.requests.review(owner, requestId),
			await h.requests.decide(owner, requestId, "reject"),
		];
		h.state.issue = { expiry: { earliest: T0 } };
		expect(await every()).toEqual([REFUSED, REFUSED, REFUSED]);
		h.state.issue = { expiry: { earliest: Number.NaN } };
		expect(await every()).toEqual([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
		// It ends while the request store works.
		h.state.issue = { expiry: { earliest: T0 + 5 } };
		const row = (await h.row(requestId)) as MandateRequestRow;
		h.state.session = {
			listPending: async () => {
				h.state.now = T0 + 5;
				return [row];
			},
			settle: async () => {
				h.state.now = T0 + 5;
				return true;
			},
		};
		expect(await h.requests.list(owner)).toEqual(REFUSED);
		h.state.now = T0;
		expect(await h.requests.decide(owner, requestId, "reject")).toEqual(REFUSED);
		h.state.now = T0;
		h.state.check = {
			resolveAnchor: async () => {
				h.state.now = T0 + 5;
				return { incarnationId: "inc-other" };
			},
		};
		expect(await h.requests.review(owner, requestId)).toEqual(REFUSED);
		expect(await h.row(requestId)).toMatchObject({ state: "pending" });
	});

	test("an origin run that expired or was stopped gets no new mandate, and loads no target", async () => {
		const h = harness();
		const expired = await h.submit(await h.start(owner, { ttl: 5_000 }));
		const { agent: _agent, ...ref } = await h.start();
		const stopped = await h.submit({ ...ref, agent });
		await h.runs.stop(owner, ref);
		h.state.now = T0 + 5_000;
		h.state.calls.length = 0;
		for (const requestId of [expired, stopped]) {
			expect(await h.requests.review(owner, requestId)).toEqual(REFUSED);
			expect(await h.requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
		}
		// Neither `lockResource()` nor `loadCheck()` was called: only the owner's identity was read.
		expect(h.state.calls).toEqual(["identity", "identity"]);
	});

	test("a request filed before the target existed never applies to it", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start(), h.proposal("later"));
		h.state.docs["t1/later"] = { incarnation: "inc-later", roles: { alice: "editor" } };
		expect(await h.requests.review(owner, requestId)).toEqual(REFUSED);
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
	});

	test("applies the catalog of the deciding process", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const narrowed = h.build({
			catalog: { operations: [READ], anchors: ["self"], maxRunTtlMs: RUN_TTL },
		});
		expect(await narrowed.review(owner, requestId)).toEqual(REFUSED);
		expect(await narrowed.decide(owner, requestId, "issue")).toEqual(REFUSED);
		const shorter = h.build({
			catalog: { operations: [READ, edit("title")], anchors: ["self"], maxRunTtlMs: 1_000 },
		});
		expect(await shorter.review(owner, requestId)).toEqual(REFUSED);
		expect(await shorter.decide(owner, requestId, "issue")).toEqual(REFUSED);
		expect(await h.grants()).toBe(1);
	});

	test("accepts only a direct owner context, never an approval or a delegation", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const approval = { id: "approval-1", status: "approved", by: alice };
		for (const context of [
			{ ...owner, approval },
			{ ...owner, onBehalfOf: alice },
			{ ...owner, dispatch: { mode: "delegated" } },
			{ tenantId: "t1" },
		])
			expect(await h.requests.decide(context as never, requestId, "issue")).toEqual(INVALID);
		for (const decision of ["approved", approval, undefined])
			expect(await h.requests.decide(owner, requestId, decision as never)).toEqual(INVALID);
		expect(await h.grants()).toBe(1);
	});

	test("loads the durable facts the policy needs, and stops without them", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start(), h.proposal("regional"));
		const region = (value?: string) => {
			h.state.check = {
				loadDurableContext: async () => (value === undefined ? {} : { durable: { region: value } }),
			};
		};
		h.state.check = { loadDurableContext: undefined } as never;
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		region();
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		region("us");
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
		region("eu");
		await approve(h, requestId);
	});

	test("an application conflict or failure leaves the request pending and issues nothing", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const failure = new Error("application failure");
		for (const [error, answer] of [
			[new AgentRunBindingConflictError(), CONFLICT],
			[failure, UNAVAILABLE],
		] as const) {
			const requests = h.build({
				recordBinding: async () => {
					throw error;
				},
			});
			expect(await requests.decide(owner, requestId, "issue")).toEqual(answer);
			expect(await h.row(requestId)).toMatchObject({ state: "pending", grantId: null });
			expect(await h.grants()).toBe(1);
		}
		expect(h.state.errors).toEqual([failure]);
		await approve(h, requestId);
	});

	test("two concurrent decisions settle once", async () => {
		const h = harness();
		const run = await h.start();
		const both = await h.submit(run);
		const approvals = await Promise.all([
			h.requests.decide(owner, both, "issue"),
			h.requests.decide(owner, both, "issue"),
		]);
		expect(approvals).toMatchObject([{ code: "APPLIED" }, { code: "ALREADY_APPLIED" }]);
		expect(await h.grants()).toBe(2);
		const mixed = await h.submit(run);
		expect(
			await Promise.all([
				h.requests.decide(owner, mixed, "reject"),
				h.requests.decide(owner, mixed, "issue"),
				h.requests.cancel(run, mixed),
			]),
		).toEqual([{ ok: true, decision: "reject", code: "APPLIED" }, CONFLICT, REFUSED]);
		expect(await h.grants()).toBe(2);
	});
});

describe("cancel", () => {
	test("withdraws only the run's own pending request", async () => {
		const h = harness();
		const run = await h.start();
		const sibling = await h.start();
		const requestId = await h.submit(run);
		expect(await h.requests.cancel(sibling, requestId)).toEqual(REFUSED);
		expect(await h.requests.cancel({ ...run, tenantId: "t2" }, requestId)).toEqual(REFUSED);
		expect(await h.requests.cancel(run, "unknown")).toEqual(REFUSED);
		expect(await h.requests.cancel({ ...run, audience: "other" }, requestId)).toEqual(REFUSED);
		expect(await h.requests.cancel({ ...run, restoreEpoch: "epoch-0" }, requestId)).toEqual(
			UNAVAILABLE,
		);
		expect(await h.requests.cancel(run, "")).toEqual(INVALID);
		// A stopped run may still withdraw what it asked for.
		const { agent: _agent, ...ref } = run;
		await h.runs.stop(owner, ref);
		expect(await h.requests.cancel(run, requestId)).toEqual({ ok: true, code: "APPLIED" });
		expect(await h.requests.cancel(run, requestId)).toEqual({ ok: true, code: "ALREADY_APPLIED" });
	});

	test("does not tell the agent how a request was decided", async () => {
		const h = harness();
		const run = await h.start();
		const issued = await h.submit(run);
		await approve(h, issued);
		const rejected = await h.submit(run);
		await h.requests.decide(owner, rejected, "reject");
		const lapsed = await h.submit(run);
		h.state.now = T0 + REQUEST_TTL;
		for (const requestId of [issued, rejected, lapsed, "unknown"])
			expect(await h.requests.cancel(run, requestId)).toEqual(REFUSED);
	});
});

describe("stored rows", () => {
	test("an unknown or malformed row fails closed everywhere", async () => {
		const broken: [string, (row: MandateRequestRow) => unknown][] = [
			["an unknown state", (row) => ({ ...row, state: "superseded" })],
			["a state without its grant", (row) => ({ ...row, state: "issued", decidedAt: T0 })],
			["a pending row with a grant", (row) => ({ ...row, grantId: "grant" })],
			["a pending row that was decided", (row) => ({ ...row, decidedAt: T0 })],
			["a proposal that is not JSON", (row) => ({ ...row, proposal: "{" })],
			["another proposal", (row) => ({ ...row, proposal: row.proposal.replace("title", "body") })],
			["a proposal in another form", (row) => ({ ...row, proposal: `${row.proposal} ` })],
			["another digest", (row) => ({ ...row, proposalDigest: `sha256:${"0".repeat(64)}` })],
			["an unreadable time", (row) => ({ ...row, expiresAt: Number.NaN })],
			["a request that outlives its mandate", (row) => ({ ...row, expiresAt: T0 + 50_001 })],
			["an unknown column", (row) => ({ ...row, note: "x" })],
			["a row of another tenant", (row) => ({ ...row, tenantId: "t2" })],
		];
		const h = harness();
		const run = await h.start();
		const requestId = await h.submit(run);
		for (const [name, tamper] of broken) {
			h.state.tamper = tamper;
			h.state.errors.length = 0;
			const answers = [
				await h.requests.review(owner, requestId),
				await h.requests.decide(owner, requestId, "issue"),
				await h.requests.decide(owner, requestId, "reject"),
				await h.requests.cancel(run, requestId),
				await h.requests.list(owner),
			];
			expect([name, answers]).toEqual([name, answers.map(() => UNAVAILABLE)]);
			expect(h.state.errors).toHaveLength(answers.length);
		}
		h.state.tamper = undefined;
		expect(await h.grants()).toBe(1);
		await approve(h, requestId);
	});

	test("a request of another audience, resource type or owner is an unknown one", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		const changes: Partial<MandateRequestRow>[] = [{ ownerId: "bob" }, { audience: "other" }];
		for (const change of changes) {
			h.state.tamper = (row) => ({ ...row, ...change });
			expect(await h.requests.review(owner, requestId)).toEqual(REFUSED);
			expect(await h.requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
		}
		expect(h.state.errors).toEqual([]);
	});

	test("a request of an earlier restore epoch can no longer be decided", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		h.state.tamper = (row) => ({ ...row, restoreEpoch: "epoch-0" });
		expect(await h.requests.review(owner, requestId)).toEqual(CONFLICT);
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(CONFLICT);
		expect(await h.requests.decide(owner, requestId, "reject")).toEqual(CONFLICT);
	});

	test("rolls the grant back when the request cannot be settled or was already issued", async () => {
		const h = harness();
		const requestId = await h.submit(await h.start());
		h.state.session = { settle: async () => false };
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		expect(await h.requests.decide(owner, requestId, "reject")).toEqual(UNAVAILABLE);
		expect(await h.grants()).toBe(1);
		h.state.session = {};
		await approve(h, requestId);
		// A row that lost its decision: the issuance record still holds the only grant.
		h.state.tamper = (row) => ({ ...row, state: "pending", grantId: null, decidedAt: null });
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		h.state.tamper = (row) => ({ ...row, grantId: "someone-elses-grant" });
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		expect(await h.grants()).toBe(2);
	});

	test("reports a store that cannot insert or changes a row inside a transaction", async () => {
		const h = harness();
		const run = await h.start();
		const requestId = await h.submit(run);
		h.state.session = { insert: async () => false };
		expect(await h.requests.submit(run, h.proposal(), "new")).toEqual(UNAVAILABLE);
		let reads = 0;
		h.state.session = {};
		h.state.tamper = (row) => {
			reads += 1;
			return reads === 2 ? { ...row, state: "rejected", decidedAt: T0 } : row;
		};
		expect(await h.requests.decide(owner, requestId, "issue")).toEqual(UNAVAILABLE);
		expect(h.state.errors).toHaveLength(2);
		expect(await h.grants()).toBe(1);
	});
});

describe("configuration", () => {
	test("refuses an incomplete or invalid configuration at startup", () => {
		const h = harness();
		const catalog = { operations: [READ], anchors: ["self"], maxRunTtlMs: 1 } as const;
		const invalid: [Record<string, unknown>, RegExp][] = [
			[{ catalog: undefined }, /catalog/],
			[{ catalog: { ...catalog, operations: [] } }, /catalog/],
			[{ catalog: { ...catalog, operations: [READ, READ] } }, /catalog/],
			[{ catalog: { ...catalog, operations: [edit()] } }, /catalog/],
			[{ catalog: { ...catalog, operations: [{ ...READ, permission: "doc:*" }] } }, /catalog/],
			[{ catalog: { ...catalog, operations: [{ ...READ, permission: "space:read" }] } }, /catalog/],
			[
				{ catalog: { ...catalog, operations: [{ ...READ, profile: "managed.delete" }] } },
				/catalog/,
			],
			[{ catalog: { ...catalog, operations: [null] } }, /catalog/],
			[{ catalog: { ...catalog, anchors: [] } }, /catalog/],
			[{ catalog: { ...catalog, anchors: ["everything"] } }, /catalog/],
			[{ catalog: { ...catalog, maxRunTtlMs: 0 } }, /catalog/],
			[{ requestTtlMs: 0 }, /requestTtlMs/],
			[{ maxPendingPerRun: 1.5 }, /maxPendingPerRun/],
			[{ maxRetries: -1 }, /maxRetries/],
			[{ store: {} }, /session\(\)/],
			[
				{
					authority: {
						...h.authority,
						dispatch: { ...h.authority.dispatch, lockResource: undefined },
					},
				},
				/lockResource\(\)/,
			],
			[{ recordBinding: "later" }, /recordBinding\(\)/],
		];
		for (const [over, message] of invalid)
			expect(() => h.build(over as Partial<Options>)).toThrow(message);
	});

	test("an approval's grant key is not one that start() can derive", () => {
		const scope = { audience: AUDIENCE, restoreEpoch: EPOCH };
		const requestId = "request-1";
		expect(mandateRequestKey({ ...scope, requestId })).not.toBe(
			startKey({ ...scope, key: requestId }),
		);
	});
});
