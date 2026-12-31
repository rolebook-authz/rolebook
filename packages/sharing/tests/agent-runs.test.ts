/**
 * Logic tests for the agent-run facade over the in-process grant store. Locking, isolation and the
 * write journals are exercised against real PostgreSQL in the adapter's suite.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import {
	canonicalValueJson,
	definePolicy,
	trustedResource,
	type DecisionEvent,
	type ResourceRef,
} from "@rolebook/core";
import { createAgentRunAttemptRuntime } from "../src/agent-run-attempt.js";
import { invokeKey, isAgentRunKey, startKey } from "../src/agent-run-key.js";
import {
	AgentRunBindingConflictError,
	createAgentRuns,
	type AgentRunAttemptScope,
	type AgentRunAuthority,
	type AgentRunBinding,
	type AgentRunRef,
	type AgentRunsOptions,
	type RunAttemptHandle,
	type RunUpdate,
	type TaskMandate,
	type VerifiedRun,
} from "../src/agent-runs.js";
import { validOpaqueId } from "../src/commands.js";
import {
	createAgentRunAttemptCursorSealer,
	createAttemptCursorSealer,
	generateListingCursorKey,
} from "../src/cursors.js";
import { bindDecisionSession } from "../src/decision-store.js";
import {
	createDelegatedAttemptSealer,
	type DelegatedAttemptHandle,
} from "../src/delegated-attempt.js";
import { delegatedCheckLoader } from "../src/delegated-check-load.js";
import type { CheckFacts, DelegatedDispatchOptions } from "../src/delegated-dispatch.js";
import {
	createDelegationGrantService,
	createInternalDelegationGrantService,
	type DelegationGrantSession,
} from "../src/delegated-grant-service.js";
import {
	createDelegationGrantModel,
	delegatedLookupKey,
	type DelegationGrantRow,
} from "../src/delegated-grants.js";
import { DelegatedWriteError, prepareWriteAttempt } from "../src/delegated-write.js";
import { createDelegationFactRegistry } from "../src/delegation-fact-registry.js";
import * as sharingRoot from "../src/index.js";
import { createMemoryDelegationGrantStore } from "../src/memory-grant-store.js";
import { toRestoreEpochGate, type RestoreEpochAuthority } from "../src/restore-epoch.js";
import { strictDelegatedCheck } from "../src/strict-delegated-check.js";

const T0 = 1_800_000_000_000;
const TTL = 60_000;
const AUDIENCE = "docs-api";
const EPOCH = "epoch-1";
const owner = { tenantId: "t1", actor: { type: "user", id: "alice" } } as const;
const agent: ResourceRef = { type: "agent", id: "writer" };
const resource: ResourceRef = { type: "doc", id: "d1" };
const HEX = "a".repeat(64);
const RUN_KEY = `agrun.v1.${HEX}${HEX}`;
/** Short enough for an application key, so it is one. */
const SHORT_FORM = `agrun.v1.${HEX}`;

const policy = definePolicy({
	version: "runs-v1",
	resources: { space: { actions: ["read"] }, doc: { actions: ["read", "edit"] } },
	roles: {
		editor: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:edit" },
			],
		},
		blocked: { scope: "doc", rules: [{ effect: "deny", permission: "doc:read" }] },
	},
});
/** Reading depends on a fact that only the application's durable loader can supply. */
const regionalPolicy = definePolicy({
	version: "runs-regional-v1",
	resources: { doc: { actions: ["read", "edit"] } },
	roles: {
		editor: {
			scope: "doc",
			rules: [
				{
					effect: "allow",
					permission: "doc:read",
					where: { fact: "context.durable.region", operator: "equals", value: "eu" },
				},
			],
		},
	},
});
const serviceOptions = {
	receivingAudience: AUDIENCE,
	registry: createDelegationFactRegistry({
		version: "runs",
		entries: [
			{ prefix: "context.durable.region", class: "durableContext", loader: "tenant-region" },
		],
	}),
	model: createDelegationGrantModel({
		delegableOperations: [
			{ profile: "check", permission: "doc:read" },
			{ profile: "managed.update", permission: "doc:edit" },
			{ profile: "managed.delete", permission: "doc:edit" },
		],
	}),
};
const update: RunUpdate = {
	resource,
	action: "edit",
	incarnationId: "inc-d1",
	expectedVersion: "1",
	postVersion: "2",
	patch: { title: "after" },
};
const mandate = (over: Partial<TaskMandate> = {}): TaskMandate => ({
	agent,
	anchor: { resource, incarnationId: "inc-d1", appliesTo: "self" },
	operations: [
		{ profile: "check", permission: "doc:read", fields: { resourceWide: true } },
		{
			profile: "managed.update",
			permission: "doc:edit",
			fields: { resourceWide: false, exact: ["title"] },
		},
	],
	expiresAt: T0 + TTL,
	idempotencyKey: "job-1",
	...over,
});

interface Receipt {
	readonly receiptId: string;
}
type Tx = DelegationGrantSession;
type Options = AgentRunsOptions<Tx, unknown, Receipt>;

function harness() {
	const state = {
		/** The database clock, and the application clock while `appNow` is unset. */
		now: T0,
		appNow: undefined as number | undefined,
		leaseStart: 0,
		leaseEnd: T0 + 10_000_000,
		epoch: EPOCH,
		seals: 0,
		transactions: 0,
		events: [] as DecisionEvent[],
		errors: [] as unknown[],
		onSeal: undefined as ((count: number) => void) | undefined,
		/** The next write's behaviour; by default the write commits. */
		write: undefined as ((token: DelegatedAttemptHandle) => Promise<never>) | undefined,
		/** An error the writer reports itself, behind the `UNAVAILABLE` it answers. */
		internal: undefined as Error | undefined,
		missing: false,
		allow: true,
		/** The agent holds a role that denies it. */
		deny: false,
		/** The live incarnation of the anchored resource. */
		incarnation: "inc-d1",
		/** Replaces parts of what the application loads for a check. */
		check: {} as Partial<CheckFacts>,
	};
	const store = createMemoryDelegationGrantStore(() => state.now);
	const service = createDelegationGrantService(serviceOptions);
	const source: RestoreEpochAuthority = {
		async admitLease({ authority }) {
			return {
				authority,
				epochSequence: "1",
				generation: "1",
				restoreEpoch: state.epoch,
				observedAtMs: state.leaseStart,
				expiresAtMs: state.leaseEnd,
			};
		},
	};
	const attempts = {
		key: generateListingCursorKey(),
		source,
		now: () => state.appNow ?? state.now,
		application: "tests",
		environment: "unit",
		authoritySet: "sharing",
	};
	const runtime = createAgentRunAttemptRuntime(attempts);
	const transaction = <T>(work: (tx: Tx) => Promise<T>) => {
		state.transactions += 1;
		return store.transaction(async (session) => {
			const pending: DecisionEvent[] = [];
			const decisionEvents = {
				append: async (event: DecisionEvent) => {
					pending.push(event);
				},
			};
			const seal = session.sealInstant;
			const tx = Object.assign(session, {
				decisionEvents,
				async sealInstant() {
					state.seals += 1;
					state.onSeal?.(state.seals);
					return seal();
				},
			});
			bindDecisionSession(tx, decisionEvents, () => {
				throw new Error("audit rollback");
			});
			const result = await work(tx);
			state.events.push(...pending);
			return result;
		});
	};
	const grantSession = async (tx: Tx) => tx;
	const facts = {
		policy,
		eligible: async () => true,
		resolveAnchor: async (ref: ResourceRef) =>
			ref.id === "d1" ? { incarnationId: state.incarnation } : undefined,
	};
	const dispatch: DelegatedDispatchOptions<Tx> = {
		service,
		adapter: { checkDelegatedStrict: strictDelegatedCheck(transaction, grantSession) },
		transaction,
		grantSession,
		loadIssue: async () => facts,
		loadPolicy: async () => policy,
		loadCheck: async (_tx, _context, ref) =>
			state.missing || ref.id !== "d1"
				? undefined
				: {
						...facts,
						resource: trustedResource(ref, [], {}),
						incarnationId: state.incarnation,
						ancestry: [],
						loadPartyBinding: async (party) => {
							const holds = (role: string) => ({
								subject: party,
								assignments: [
									{ subject: party, role, scope: { resource: ref, appliesTo: "self" as const } },
								],
							});
							if (state.allow && party.id === "alice") return holds("editor");
							if (state.deny && party.id === agent.id) return holds("blocked");
							return { subject: party, assignments: [] };
						},
						...state.check,
					},
		protectedWriter: () => {
			throw new Error("The facade never uses the generic writer");
		},
	};
	const committed = new Map<string, { readonly digest: string; readonly receipt: Receipt }>();
	const authority: AgentRunAuthority<Tx, Receipt> = {
		dispatch,
		resourceType: "doc",
		authorityEpoch: EPOCH,
		admitRestoreEpoch: runtime.admitRestoreEpoch,
		sealAttempt: runtime.sealAttempt,
		openAttempt: runtime.openAttempt,
		writer(scope, report) {
			const invocation = runtime.forInvocation(scope);
			return {
				withManagedUpdate(input) {
					if (Object.hasOwn(input.patch, "unknown")) throw new TypeError("Unknown managed field");
					return (async () => {
						const attempt = await invocation.prepare(EPOCH, input);
						if (state.write) await state.write(attempt.token);
						if (state.internal) {
							report?.(state.internal);
							throw new DelegatedWriteError("UNAVAILABLE", attempt.token);
						}
						const { lookupKey } = attempt.handle.identity;
						const found = committed.get(lookupKey);
						if (found && found.digest !== attempt.handle.intentDigest)
							throw new DelegatedWriteError("CONFLICT", attempt.token);
						const receipt = found?.receipt ?? { receiptId: `r${committed.size + 1}` };
						committed.set(lookupKey, { digest: attempt.handle.intentDigest, receipt });
						return {
							status: found ? ("replayed" as const) : ("committed" as const),
							receipt,
							attemptHandle: attempt.token,
						};
					})();
				},
				async resolveOutcomeForIntent(token, input) {
					const opened = await invocation.open(token);
					if (state.internal) report?.(state.internal);
					if (!opened || state.internal) return { status: "unavailable" };
					if (!input) return { status: "conflict" };
					const found = committed.get(opened.handle.identity.lookupKey);
					return found ? { status: "receipt", receipt: found.receipt } : { status: "void" };
				},
			};
		},
	};
	const build = (over: Partial<Options> = {}) =>
		createAgentRuns<Tx, unknown, Receipt>({
			authority,
			verifyRun: (credential) => credential as VerifiedRun | undefined,
			maxRunTtlMs: TTL,
			onInternalError: (error) => state.errors.push(error),
			...over,
		});
	const runs = build();
	const started = async (over: Partial<TaskMandate> = {}) => {
		const result = await runs.start(owner, mandate(over));
		if (!result.ok) throw new Error(result.code);
		return { ...result.run, agent };
	};
	const boundRun = async (over: Partial<TaskMandate> = {}) => {
		const result = await runs.bind(await started(over));
		if (!result.ok) throw new Error(result.code);
		return result.run;
	};
	const grants = async () => {
		const page = await store.transaction((session) =>
			service.listGrants({
				session,
				tenantId: owner.tenantId,
				trustedActor: owner.actor,
				dispatch: { mode: "direct" },
				request: { limit: 100, includeInactive: true },
			}),
		);
		if (!page.ok) throw new Error(page.code);
		return page.grants;
	};
	return {
		state,
		store,
		service,
		attempts,
		runtime,
		dispatch,
		authority,
		facts,
		build,
		runs,
		started,
		boundRun,
		grants,
	};
}

describe("internal keys", () => {
	test("derive from the documented canonical values and are never application keys", () => {
		const sha = (value: unknown) =>
			createHash("sha512")
				.update(canonicalValueJson(value as never))
				.digest("hex");
		const start = startKey({ audience: "a", restoreEpoch: "e", key: "k" });
		expect(start).toBe(
			`agrun.v1.${sha({ v: "rolebook/agent-run-start/v1", audience: "a", restoreEpoch: "e", key: "k" })}`,
		);
		const scope = { tenantId: "t", audience: "a", runId: "r", invocationId: "i" };
		const key = invokeKey(scope);
		expect(key).toBe(
			`agrun.v1.${sha({ v: "rolebook/agent-run-invocation/v1", tenant: "t", audience: "a", runId: "r", invocationId: "i" })}`,
		);
		for (const field of ["tenantId", "audience", "runId", "invocationId"] as const)
			expect(invokeKey({ ...scope, [field]: "other" })).not.toBe(key);
		for (const derived of [start, key, RUN_KEY]) {
			expect(derived).toHaveLength(137);
			expect(isAgentRunKey(derived)).toBe(true);
			expect(validOpaqueId(derived)).toBe(false);
		}
		expect(validOpaqueId(SHORT_FORM)).toBe(true);
		for (const other of [
			SHORT_FORM,
			`sha512:${HEX}${HEX}`,
			`agrun.v2.${HEX}${HEX}`,
			`agrun.v1.${HEX}${HEX.toUpperCase()}`,
			`${RUN_KEY}0`,
			RUN_KEY.slice(0, -1),
			`${RUN_KEY}\n`,
			` ${RUN_KEY}`,
			"agrun.v1.",
			"agrun",
			undefined,
			42,
		])
			expect(isAgentRunKey(other)).toBe(false);
	});

	test("generic issuance refuses them before any fact, grant or receipt read", async () => {
		for (const service of [
			createDelegationGrantService(serviceOptions),
			createInternalDelegationGrantService(serviceOptions),
		]) {
			const touched: string[] = [];
			const session = new Proxy({} as DelegationGrantSession, {
				get: (_target, key) => {
					touched.push(String(key));
					return undefined;
				},
			});
			const input = {
				session,
				tenantId: "t1",
				trustedActor: owner.actor,
				dispatch: { mode: "direct" } as const,
				idempotencyKey: RUN_KEY,
				request: { delegate: agent },
				loadAuthority: async () => {
					touched.push("loadAuthority");
					throw new Error("must not load");
				},
			};
			const refused = { ok: false, code: "INVALID_REQUEST", reason: "malformed_request" } as const;
			expect(await service.issueRoot(input)).toEqual(refused);
			expect(await service.issueChild({ ...input, parentId: "p" })).toEqual(refused);
			expect(touched).toEqual([]);
			// The shorter form is an ordinary key: it gets as far as the receipt store.
			for (const issue of [
				() => service.issueRoot({ ...input, idempotencyKey: SHORT_FORM }),
				() => service.issueChild({ ...input, idempotencyKey: SHORT_FORM, parentId: "p" }),
			]) {
				expect(await issue()).toMatchObject({ code: "UNAVAILABLE", reason: "missing_write_store" });
				expect(touched.splice(0)).toEqual(["readWrite", "claimWrite"]);
			}
			// The runs facade accepts either kind of genuine service.
			const { authority, build } = harness();
			expect(
				build({ authority: { ...authority, dispatch: { ...authority.dispatch, service } } }),
			).toBeDefined();
		}
	});

	test("no generic sealer or write preparation issues or opens one", async () => {
		const { attempts, runtime, state } = harness();
		const scope: AgentRunAttemptScope = {
			tenantId: "t1",
			actor: agent,
			representedSubject: owner.actor,
			audience: AUDIENCE,
			runId: "run",
			restoreEpoch: EPOCH,
			invocationId: "i1",
		};
		const invocation = runtime.forInvocation(scope);
		const { token } = await invocation.prepare(EPOCH, update);
		const generic = createDelegatedAttemptSealer({
			...attempts,
			authority: {
				application: "tests",
				environment: "unit",
				tenant: "t1",
				authoritySet: "sharing",
			},
		});
		const identity = (idempotencyKey: string) => ({
			tenantId: "t1",
			actor: agent,
			representedSubject: owner.actor,
			profile: "managed.update" as const,
			idempotencyKey,
		});
		const run = identity(invocation.idempotencyKey);
		await expect(generic.issue(run, update)).rejects.toBeInstanceOf(TypeError);
		await expect(generic.issueForExecution(run, update)).rejects.toBeInstanceOf(TypeError);
		await expect(generic.openForExecution(token, run, update)).rejects.toBeInstanceOf(TypeError);
		expect(await generic.open(token, { tenantId: "t1", actor: agent })).toBeNull();
		// The same sealer serves every application key, and the run's runtime never opens those.
		const free = await generic.issue(identity(SHORT_FORM), update);
		if (!free) throw new Error("Missing generic token");
		expect(await generic.open(free, { tenantId: "t1", actor: agent })).not.toBeNull();
		expect(await invocation.open(free)).toBeNull();
		expect(await invocation.open(token)).not.toBeNull();
		expect(runtime.sealAttempt(scope, free)).toBeUndefined();

		const context = { tenantId: "t1", actor: agent };
		const dispatch = {
			mode: "delegated" as const,
			actor: agent,
			representedSubject: owner.actor,
			grantId: "g",
			audience: AUDIENCE,
		};
		for (const profile of [
			"protected.update",
			"managed.update",
			"managed.updates",
			"managed.delete",
			"managed.move",
		] as const) {
			const prepare = (key: string) =>
				prepareWriteAttempt(generic, context, EPOCH, profile, key, update, { dispatch });
			for (const key of [RUN_KEY, invocation.idempotencyKey])
				await expect(prepare(key)).rejects.toBeInstanceOf(TypeError);
			for (const key of ["free", SHORT_FORM])
				expect(await prepare(key)).toMatchObject({
					dispatch,
					handle: { identity: { profile, idempotencyKey: key } },
				});
		}
		expect(state.transactions).toBe(0);
	});
});

describe("attempt handles", () => {
	const scope: AgentRunAttemptScope = {
		tenantId: "t1",
		actor: agent,
		representedSubject: owner.actor,
		audience: AUDIENCE,
		runId: "run",
		restoreEpoch: EPOCH,
		invocationId: "i1",
	};

	test("have one length and open only for the invocation that produced them", async () => {
		const { runtime, attempts, state } = harness();
		const { token } = await runtime.forInvocation(scope).prepare(EPOCH, update);
		const handle = runtime.sealAttempt(scope, token);
		if (!handle) throw new Error("Missing handle");
		expect(handle).toHaveLength(21_903);
		expect(handle).not.toBe(token);
		const inner = runtime.openAttempt(scope, handle);
		if (!inner) throw new Error("Missing token");
		// A fresh token over the unchanged payload.
		expect(inner).not.toBe(token);
		const cursor = createAttemptCursorSealer(attempts.key);
		expect(cursor.unseal(inner, scope)).toBe(cursor.unseal(token, scope));
		const other = { type: "agent", id: "other" };
		for (const changed of [
			{ tenantId: "t2" },
			{ actor: other },
			{ representedSubject: other },
			{ audience: "other" },
			{ runId: "other" },
			{ restoreEpoch: "epoch-2" },
			{ invocationId: "i2" },
		]) {
			expect(runtime.openAttempt({ ...scope, ...changed }, handle)).toBeUndefined();
			expect(runtime.sealAttempt({ ...scope, ...changed }, token)).toBeUndefined();
		}
		expect(runtime.openAttempt(scope, token)).toBeUndefined();
		expect(runtime.sealAttempt(scope, handle as unknown as DelegatedAttemptHandle)).toBeUndefined();
		for (const configuration of [
			{ key: generateListingCursorKey() },
			{ environment: "other" },
			{ application: "other" },
			{ authoritySet: "other" },
		])
			expect(
				createAgentRunAttemptRuntime({ ...attempts, ...configuration }).openAttempt(scope, handle),
			).toBeUndefined();
		// A payload of another profile is not an invocation, even under the right key and scope.
		const payload = JSON.parse(cursor.unseal(token, scope)) as object;
		const forged = cursor.seal(
			canonicalValueJson({ ...payload, profile: "managed.delete" } as never),
			scope,
		) as DelegatedAttemptHandle;
		expect(runtime.sealAttempt(scope, forged)).toBeUndefined();
		// The admitted epoch, not only the sealed one, decides whether the token opens.
		state.epoch = "epoch-2";
		expect(await runtime.forInvocation(scope).open(token)).toBeNull();
		await expect(runtime.forInvocation(scope).prepare(EPOCH, update)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("authenticate every part of their scope", () => {
		const sealer = createAgentRunAttemptCursorSealer(generateListingCursorKey());
		const handle = sealer.seal("payload", scope);
		expect(sealer.unseal(handle, scope)).toBe("payload");
		for (const changed of [
			{ tenantId: "t2" },
			{ actor: { ...agent, type: "user" } },
			{ actor: { ...agent, id: "other" } },
			{ audience: "other" },
			{ runId: "other" },
			{ restoreEpoch: "epoch-2" },
			{ invocationId: "i2" },
		])
			expect(() => sealer.unseal(handle, { ...scope, ...changed })).toThrow();
	});

	test("need an explicit sealing key", () => {
		expect(() => createAgentRunAttemptCursorSealer(undefined)).toThrow(TypeError);
		const sealer = createAgentRunAttemptCursorSealer(generateListingCursorKey());
		expect(() => sealer.seal("", scope)).toThrow();
		expect(() => sealer.seal("x".repeat(8193), scope)).toThrow();
	});
});

describe("construction", () => {
	test("rejects misconfiguration with TypeError", () => {
		const { build, authority, dispatch, service } = harness();
		for (const maxRunTtlMs of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1" as never])
			expect(() => build({ maxRunTtlMs })).toThrow(TypeError);
		for (const over of [
			{ verifyRun: undefined },
			{ recordBinding: null },
			{ onInternalError: "log" },
		])
			expect(() => build(over as never)).toThrow(TypeError);
		for (const key of [
			"admitRestoreEpoch",
			"writer",
			"sealAttempt",
			"openAttempt",
			"resourceType",
			"authorityEpoch",
		])
			expect(() => build({ authority: { ...authority, [key]: undefined } })).toThrow(TypeError);
		for (const key of ["transaction", "grantSession", "loadIssue", "loadCheck", "loadPolicy"])
			expect(() =>
				build({ authority: { ...authority, dispatch: { ...dispatch, [key]: 1 } as never } }),
			).toThrow(TypeError);
		expect(() =>
			build({ authority: { ...authority, dispatch: { ...dispatch, service: { ...service } } } }),
		).toThrow("createDelegationGrantService");
		const { checkDelegatedStrict } = dispatch.adapter;
		for (const adapter of [
			undefined,
			{},
			{ checkDelegatedStrict: async () => ({ allowed: true, code: "ALLOWED" }) },
			{ checkDelegatedStrict: checkDelegatedStrict.bind(undefined) },
		])
			expect(() =>
				build({ authority: { ...authority, dispatch: { ...dispatch, adapter } as never } }),
			).toThrow("strict delegated check");
	});

	test("is not part of the package root", () => {
		for (const name of ["createAgentRuns", "AgentRunBindingConflictError", "isAgentRunKey"])
			expect(sharingRoot).not.toHaveProperty(name);
	});

	test("captures the verified check once", async () => {
		const h = harness();
		const adapter = { ...h.dispatch.adapter };
		const runs = h.build({ authority: { ...h.authority, dispatch: { ...h.dispatch, adapter } } });
		adapter.checkDelegatedStrict = async () => ({ allowed: false, code: "REFUSED" });
		const bound = await runs.bind(await h.started());
		if (!bound.ok) throw new Error(bound.code);
		expect(await bound.run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: true,
			code: "ALLOWED",
		});
	});
});

describe("start", () => {
	test("issues one bounded root grant and replays it, even past its lifetime", async () => {
		const h = harness();
		const bindings: AgentRunBinding[] = [];
		const runs = h.build({
			recordBinding: async (_tx, binding) => {
				bindings.push(binding);
			},
		});
		const first = await runs.start(owner, mandate());
		if (!first.ok) throw new Error(first.code);
		expect(first).toEqual({
			ok: true,
			code: "APPLIED",
			run: {
				tenantId: "t1",
				audience: AUDIENCE,
				runId: expect.any(String),
				restoreEpoch: EPOCH,
			},
		});
		expect(await h.grants()).toMatchObject([
			{ id: first.run.runId, representedSubject: owner.actor, delegate: agent },
		]);
		await h.store.transaction(async (session) => {
			const row = (await session.readGrant("t1", first.run.runId)) as DelegationGrantRow;
			expect(row.maxOnwardHops).toBe(0);
			const bounds = JSON.parse(row.bounds) as Record<string, unknown>;
			expect(bounds.modes).toEqual(["check", "write"]);
			expect(bounds.anchors).toHaveLength(1);
		});
		h.state.now += TTL * 2;
		const again = await runs.start(
			owner,
			mandate({ operations: [...mandate().operations].reverse() }),
		);
		expect(again).toEqual({ ...first, code: "ALREADY_APPLIED" });
		expect(bindings).toEqual([
			{ owner, idempotencyKey: "job-1", run: first.run },
			{ owner, idempotencyKey: "job-1", run: first.run },
		]);
		expect(await runs.start(owner, mandate({ expiresAt: T0 + TTL - 1 }))).toEqual({
			ok: false,
			code: "CONFLICT",
		});
		expect(await h.grants()).toHaveLength(1);
		expect(h.state.errors).toEqual([]);
	});

	test("a lost acknowledgement is replayed as the run that committed", async () => {
		const h = harness();
		let lose = true;
		const lost = new Error("connection reset after COMMIT");
		const runs = h.build({
			authority: {
				...h.authority,
				dispatch: {
					...h.dispatch,
					transaction: async (work) => {
						const result = await h.dispatch.transaction(work);
						if (lose) throw lost;
						return result;
					},
				},
			},
		});
		expect(await runs.start(owner, mandate())).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(h.state.errors.splice(0)).toEqual([lost]);
		const [committed] = await h.grants();
		if (!committed) throw new Error("Missing grant");
		lose = false;
		// Now, and once the mandate could no longer start a new run.
		for (const elapsed of [0, TTL * 2]) {
			h.state.now = T0 + elapsed;
			expect(await runs.start(owner, mandate())).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
				run: { runId: committed.id },
			});
		}
		expect(h.state.errors).toEqual([]);
	});

	test("one key names one mandate: any changed part conflicts", async () => {
		const h = harness();
		const run = await h.started();
		const { anchor, operations } = mandate();
		const [check] = operations;
		if (!check) throw new Error("Missing operation");
		const changes: Partial<TaskMandate>[] = [
			{ agent: { type: "agent", id: "other" } },
			{ anchor: { ...anchor, incarnationId: "inc-other" } },
			{ anchor: { ...anchor, resource: { type: "doc", id: "d2" } } },
			{ anchor: { ...anchor, appliesTo: "descendants" } },
			{ operations: [check] },
			{ expiresAt: T0 + TTL - 1 },
		];
		for (const changed of changes)
			expect([changed, await h.runs.start(owner, mandate(changed))]).toEqual([
				changed,
				{ ok: false, code: "CONFLICT" },
			]);
		expect(await h.grants()).toMatchObject([{ id: run.runId, status: "active" }]);
		expect(h.state.errors).toEqual([]);
	});

	test("replays the original mandate after its anchor was replaced", async () => {
		const h = harness();
		const run = await h.started();
		h.state.incarnation = "inc-new";
		expect(await h.runs.start(owner, mandate())).toEqual({
			ok: true,
			code: "ALREADY_APPLIED",
			run: refOf(run),
		});
		// The replay names history. The run has no authority over the replacement.
		const bound = await h.runs.bind(run);
		if (!bound.ok) throw new Error(bound.code);
		expect(await bound.run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: false,
			code: "UNAVAILABLE",
		});
		expect(await h.runs.start(owner, mandate({ idempotencyKey: "job-2" }))).toMatchObject({
			ok: false,
		});
		expect(await h.grants()).toHaveLength(1);
	});

	test("bounds the lifetime of a new run by the database clock", async () => {
		const h = harness();
		for (const expiresAt of [T0, T0 - 1, T0 + TTL + 1])
			expect(await h.runs.start(owner, mandate({ expiresAt }))).toEqual({
				ok: false,
				code: "REFUSED",
			});
		expect(await h.grants()).toEqual([]);
		expect((await h.runs.start(owner, mandate({ expiresAt: T0 + TTL }))).ok).toBe(true);
		// The lifetime is measured from before issuance: a slow issuance cannot shorten it.
		const slow = harness();
		slow.state.onSeal = (count) => {
			if (count === 2) slow.state.now += 10;
		};
		expect(await slow.runs.start(owner, mandate({ expiresAt: T0 + TTL + 5 }))).toEqual({
			ok: false,
			code: "REFUSED",
		});
	});

	test("accepts only the closed mandate schema", async () => {
		const h = harness();
		const [check, write] = mandate().operations;
		if (!check || !write) throw new Error("Missing operation");
		const invalid: unknown[] = [
			undefined,
			null,
			[],
			{ ...mandate(), audience: AUDIENCE },
			{ ...mandate(), agent: { type: "agent" } },
			{ ...mandate(), agent: { ...agent, extra: 1 } },
			{ ...mandate(), anchor: [mandate().anchor] },
			{ ...mandate(), anchor: { ...mandate().anchor, appliesTo: "all" } },
			{ ...mandate(), idempotencyKey: "" },
			{ ...mandate(), idempotencyKey: "x".repeat(129) },
			{ ...mandate(), expiresAt: "soon" },
			{ ...mandate(), expiresAt: 0 },
			{ ...mandate(), operations: check },
			{ ...mandate(), operations: [] },
			{ ...mandate(), operations: [null] },
			{ ...mandate(), operations: [check, check] },
			{ ...mandate(), operations: [{ ...check, extra: 1 }] },
			{ ...mandate(), operations: [{ ...check, permission: "doc:*" }] },
			{ ...mandate(), operations: [{ ...check, permission: "space:read" }] },
			{ ...mandate(), operations: [{ ...check, profile: "admin" }] },
			{ ...mandate(), operations: [{ ...write, profile: "managed.delete" }] },
			{
				...mandate(),
				operations: [{ ...write, fields: { resourceWide: true, exact: ["title"] } }],
			},
			{ ...mandate(), operations: [{ ...write, fields: { resourceWide: false, exact: [] } }] },
			{ ...mandate(), operations: [{ ...write, fields: { resourceWide: false } }] },
			Object.defineProperty(mandate(), "agent", { enumerable: true, get: () => agent }),
			new Proxy(mandate(), {}),
		];
		for (const value of invalid)
			expect(await h.runs.start(owner, value as TaskMandate)).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
		for (const value of [
			undefined,
			{ ...owner, extra: 1 },
			{ ...owner, tenantId: "" },
			{ ...owner, actor: "alice" },
		])
			expect(await h.runs.start(value as never, mandate())).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
		expect(h.state.transactions).toBe(0);
		// Well formed, but refused by the grant model itself.
		expect(await h.runs.start(owner, mandate({ agent: owner.actor }))).toEqual({
			ok: false,
			code: "REFUSED",
		});
	});

	test("captures its input before the first await", async () => {
		const h = harness();
		const mutable = structuredClone(mandate()) as { agent: { type: string; id: string } };
		const context = structuredClone(owner) as unknown as { tenantId: string };
		const pending = h.runs.start(context as never, mutable as never);
		mutable.agent.id = "mallory";
		context.tenantId = "t2";
		expect(await pending).toMatchObject({ ok: true, run: { tenantId: "t1" } });
		expect(await h.grants()).toMatchObject([{ delegate: agent }]);
	});

	test("fresh issuance checks the owner projection and mandate end after recording the binding", async () => {
		for (const boundary of ["projection", "mandate"]) {
			const h = harness();
			const end = T0 + 5;
			const runs = h.build({
				authority: {
					...h.authority,
					dispatch: {
						...h.dispatch,
						loadIssue: async () => ({
							...h.facts,
							expiry: { earliest: boundary === "projection" ? end : null },
						}),
					},
				},
				async recordBinding() {
					h.state.now = end;
				},
			});
			const task = mandate({ expiresAt: boundary === "mandate" ? end : T0 + TTL });
			expect(await runs.start(owner, task)).toEqual({ ok: false, code: "REFUSED" });
			expect(h.state.now).toBe(end);
			expect(await h.grants()).toEqual([]);
			expect(h.state.errors).toEqual([]);
		}
	});

	test("replay still names the expired run when owner evidence ends during binding", async () => {
		const h = harness();
		const first = await h.runs.start(owner, mandate());
		if (!first.ok) throw new Error(first.code);
		h.state.now += TTL;
		const end = h.state.now + 1;
		const runs = h.build({
			authority: {
				...h.authority,
				dispatch: {
					...h.dispatch,
					loadIssue: async () => ({ ...h.facts, expiry: { earliest: end } }),
				},
			},
			async recordBinding() {
				h.state.now = end;
			},
		});
		expect(await runs.start(owner, mandate())).toEqual({ ...first, code: "ALREADY_APPLIED" });
		expect(await h.grants()).toHaveLength(1);
	});

	test("needs the configured restore epoch before the transaction and at its end", async () => {
		const h = harness();
		const unavailable = { ok: false, code: "UNAVAILABLE" } as const;
		h.state.epoch = "epoch-2";
		expect(await h.runs.start(owner, mandate())).toEqual(unavailable);
		h.state.epoch = EPOCH;
		h.state.leaseEnd = T0;
		expect(await h.runs.start(owner, mandate())).toEqual(unavailable);
		expect(h.state.transactions).toBe(0);
		h.state.leaseEnd = T0 + 5;
		// The lease ends while the application records its binding.
		let bindings = 0;
		const runs = h.build({
			recordBinding: async () => {
				bindings += 1;
				h.state.now = T0 + 5;
			},
		});
		expect(await runs.start(owner, mandate())).toEqual(unavailable);
		expect(bindings).toBe(1);
		expect(h.state.seals).toBe(4);
		expect(await h.grants()).toEqual([]);
		expect(h.state.errors).toEqual([]);
	});

	test("a binding conflict rolls back and is never retried or reported", async () => {
		const h = harness();
		class Wrapped extends AgentRunBindingConflictError {
			override readonly cause = Object.assign(new Error("db"), { code: "40001" });
		}
		const seen: unknown[] = [];
		const authority = {
			...h.authority,
			dispatch: {
				...h.dispatch,
				transaction: async <T>(work: (tx: Tx) => Promise<T>) =>
					h.dispatch.transaction(work).catch((error: unknown) => {
						seen.push(error);
						throw error;
					}),
			},
		};
		for (const conflict of [new AgentRunBindingConflictError(), new Wrapped()]) {
			const runs = h.build({
				authority,
				recordBinding: async () => {
					throw conflict;
				},
			});
			expect(await runs.start(owner, mandate())).toEqual({ ok: false, code: "CONFLICT" });
		}
		expect(seen).toHaveLength(2);
		for (const error of seen) {
			expect(error).not.toBeInstanceOf(AgentRunBindingConflictError);
			expect(error).not.toHaveProperty("code");
			expect(error).not.toHaveProperty("cause");
		}
		expect(h.state.errors).toEqual([]);
		expect(await h.grants()).toEqual([]);
		// A conflict on a replay leaves the grant of the earlier start alone.
		const run = await h.started();
		const refusing = h.build({
			recordBinding: async () => {
				throw new AgentRunBindingConflictError();
			},
		});
		expect(await refusing.start(owner, mandate())).toEqual({ ok: false, code: "CONFLICT" });
		expect(await h.grants()).toMatchObject([{ id: run.runId, status: "active" }]);
		// Anything else reaches the adapter's retry loop untouched, then is reported.
		const retryable = Object.assign(new Error("serialize"), { code: "40001" });
		const runs = h.build({
			authority,
			recordBinding: async () => {
				throw retryable;
			},
		});
		expect(await runs.start(owner, mandate())).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(seen.at(-1)).toBe(retryable);
		expect(h.state.errors).toEqual([retryable]);
	});
});

describe("bind", () => {
	test("maps what verifyRun answers", async () => {
		const h = harness();
		const run = await h.started();
		h.state.transactions = 0;
		expect(await h.runs.bind(undefined)).toEqual({ ok: false, code: "REFUSED" });
		expect(h.state.errors).toEqual([]);
		const failure = new Error("introspection offline");
		const throwing = h.build({
			verifyRun: () => {
				throw failure;
			},
		});
		expect(await throwing.bind("token")).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(h.state.errors.splice(0)).toEqual([failure]);
		const { agent: _agent, ...anonymous } = run;
		for (const malformed of [
			null,
			"run",
			anonymous,
			{ ...run, extra: 1 },
			{ ...run, runId: "" },
			{ ...run, agent: "writer" },
		]) {
			expect(await h.runs.bind(malformed)).toEqual({ ok: false, code: "UNAVAILABLE" });
			expect(h.state.errors.splice(0)).toHaveLength(1);
		}
		expect(h.state.transactions).toBe(0);
	});

	test("accepts an opaque credential and keeps its own copy of the verified run", async () => {
		const h = harness();
		const issued = await h.started();
		const record = structuredClone(issued) as {
			-readonly [K in keyof VerifiedRun]: VerifiedRun[K];
		} & { agent: { id: string } };
		const seen: unknown[] = [];
		const runs = h.build({
			verifyRun: async (credential) => {
				seen.push(credential);
				return credential === "opaque-credential" ? record : undefined;
			},
		});
		expect(await runs.bind("another-credential")).toEqual({ ok: false, code: "REFUSED" });
		const bound = await runs.bind("opaque-credential");
		if (!bound.ok) throw new Error(bound.code);
		expect(seen).toEqual(["another-credential", "opaque-credential"]);
		// The application's record is live. Changing it later cannot redirect the bound run.
		record.tenantId = "t2";
		record.runId = "other";
		record.restoreEpoch = "epoch-2";
		record.agent.id = "mallory";
		expect(bound.run.run).toEqual(issued);
		expect(Object.isFrozen(bound.run.run)).toBe(true);
		expect(await bound.run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: true,
			code: "ALLOWED",
		});
		expect(h.state.events).toMatchObject([{ tenantId: "t1", actor: agent, subject: owner.actor }]);
		expect(h.state.errors).toEqual([]);
	});

	test("compares the audience before the epoch, and the epoch before the grant", async () => {
		const h = harness();
		const run = await h.started();
		h.state.transactions = 0;
		let admissions = 0;
		const runs = h.build({
			authority: {
				...h.authority,
				admitRestoreEpoch: (tenantId) => {
					admissions += 1;
					return h.authority.admitRestoreEpoch(tenantId);
				},
			},
		});
		h.state.epoch = "epoch-2";
		expect(await runs.bind({ ...run, audience: "other" })).toEqual({ ok: false, code: "REFUSED" });
		expect(admissions).toBe(0);
		expect(await runs.bind(run)).toEqual({ ok: false, code: "UNAVAILABLE" });
		h.state.epoch = EPOCH;
		expect(await runs.bind({ ...run, restoreEpoch: "epoch-0" })).toEqual({
			ok: false,
			code: "UNAVAILABLE",
		});
		expect(h.state.transactions).toBe(0);
		h.state.leaseEnd = T0 + 5;
		h.state.onSeal = () => {
			h.state.now = T0 + 5;
		};
		expect(await runs.bind(run)).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(h.state.errors).toEqual([]);
	});

	test("refuses every grant start() could not have issued and reports corruption", async () => {
		const h = harness();
		const run = await h.started();
		let row: unknown;
		const runs = h.build({
			authority: {
				...h.authority,
				dispatch: {
					...h.dispatch,
					transaction: (work) =>
						h.dispatch.transaction((tx) => work(Object.assign(tx, { readGrant: async () => row }))),
				},
			},
		});
		const stored = (await h.store.transaction((session) =>
			session.readGrant("t1", run.runId),
		)) as DelegationGrantRow;
		const bounds = JSON.parse(stored.bounds) as {
			operations: { profile: string; permission: string; fields: object }[];
			anchors: object[];
			modes: string[];
		};
		const withBounds = (over: object) => ({
			...stored,
			bounds: canonicalValueJson({ ...bounds, ...over } as never),
		});
		const writeOnly = (operation: object) =>
			withBounds({ operations: [operation], modes: ["write"] });
		const child = {
			...stored,
			depth: 1,
			parentId: "root",
			rootId: "root",
			maxOnwardHops: null,
			issuerType: "user",
			issuerId: "middle",
		};
		const exact = { resourceWide: false, exact: ["title"] };
		const refused: Record<string, unknown> = {
			missing: undefined,
			"another id": { ...stored, id: "other", rootId: "other" },
			"another tenant": { ...stored, tenantId: "t2" },
			"another delegate": { ...stored, delegateId: "other" },
			"another audience": { ...stored, audience: "other" },
			"healthy child": child,
			"onward hops": { ...stored, maxOnwardHops: 1 },
			"two anchors": withBounds({
				anchors: [
					...bounds.anchors,
					{ resource: { type: "doc", id: "d2" }, incarnationId: "i", appliesTo: "self" },
				],
			}),
			"deferred profile": writeOnly({
				profile: "managed.delete",
				permission: "doc:edit",
				fields: exact,
			}),
			"another type": writeOnly({
				profile: "managed.update",
				permission: "space:read",
				fields: exact,
			}),
			"resource-wide write": writeOnly({
				profile: "managed.update",
				permission: "doc:edit",
				fields: { resourceWide: true, exact: ["title"] },
			}),
		};
		for (const [name, value] of Object.entries(refused)) {
			row = value;
			expect([name, await runs.bind(run)]).toEqual([name, { ok: false, code: "REFUSED" }]);
		}
		expect(h.state.errors).toEqual([]);
		const corrupt: Record<string, unknown> = {
			undecodable: { ...stored, bounds: "{}" },
			"extra column": { ...stored, extra: 1 },
			"child without parent": { ...child, parentId: null },
			"child with hops": { ...child, maxOnwardHops: 0 },
			"child of itself": { ...child, parentId: run.runId, rootId: run.runId },
			"child issued by its subject": { ...child, issuerId: owner.actor.id },
			"child issued by its delegate": { ...child, issuerType: agent.type, issuerId: agent.id },
			"child of its own subject": {
				...child,
				rootSubjectType: agent.type,
				rootSubjectId: agent.id,
			},
			"foreign issuer": { ...stored, issuerId: "mallory" },
		};
		for (const [name, value] of Object.entries(corrupt)) {
			row = value;
			expect([name, await runs.bind(run)]).toEqual([name, { ok: false, code: "UNAVAILABLE" }]);
			expect([name, h.state.errors.splice(0).length]).toEqual([name, 1]);
		}
		row = stored;
		expect(await runs.bind(run)).toMatchObject({ ok: true, run: { run } });
	});

	test("still binds a stopped or expired run, which then has no authority", async () => {
		const h = harness();
		const run = await h.started();
		expect(await h.runs.stop(owner, refOf(run))).toEqual(STOPPED);
		h.state.now += TTL * 2;
		const bound = await h.runs.bind(run);
		if (!bound.ok) throw new Error(bound.code);
		expect(await bound.run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
	});
});

const STOPPED = { ok: true, code: "APPLIED" } as const;
const refOf = ({ agent: _agent, ...ref }: VerifiedRun): AgentRunRef => ref;

describe("check", () => {
	test("answers from the strict check and records one event per decision", async () => {
		const h = harness();
		const run = await h.boundRun();
		const read = { resource, permission: "doc:read" };
		expect(await run.check(read)).toEqual({ allowed: true, code: "ALLOWED" });
		h.state.allow = false;
		expect(await run.check(read)).toEqual({ allowed: false, code: "REFUSED" });
		h.state.allow = true;
		expect(await run.check({ ...read, field: "title" })).toMatchObject({ code: "REFUSED" });
		// A missing target is refused through the same grant discovery and recorded alike.
		expect(await run.check({ ...read, resource: { type: "doc", id: "gone" } })).toMatchObject({
			code: "REFUSED",
		});
		expect(h.state.events.map(({ code }) => code)).toEqual([
			"ALLOWED",
			"REFUSED",
			"REFUSED",
			"REFUSED",
		]);
		expect(h.state.events[0]).toMatchObject({ actor: agent, subject: owner.actor });
	});

	test("a rule that denies the agent refuses what the owner may do", async () => {
		const h = harness();
		const run = await h.boundRun();
		h.state.deny = true;
		expect(await run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(h.state.events).toMatchObject([{ outcome: "denied", code: "REFUSED" }]);
		h.state.deny = false;
		expect(await run.check({ resource, permission: "doc:read" })).toMatchObject({ allowed: true });
		expect(h.state.errors).toEqual([]);
	});

	test("evidence the application cannot supply gives no authority", async () => {
		const h = harness();
		const run = await h.boundRun();
		const read = { resource, permission: "doc:read" };
		const unavailable = { allowed: false, code: "UNAVAILABLE" } as const;
		// The resource names an ancestor whose incarnation was not loaded.
		h.state.check = { resource: trustedResource(resource, [{ type: "space", id: "s1" }], {}) };
		expect(await run.check(read)).toEqual(unavailable);
		// The policy needs a durable fact and no loader is configured.
		h.state.check = { policy: regionalPolicy };
		expect(await run.check(read)).toEqual(unavailable);
		expect(h.state.events.map(({ code }) => code)).toEqual(["UNAVAILABLE", "UNAVAILABLE"]);
		const loaded: (readonly string[])[] = [];
		h.state.check = {
			policy: regionalPolicy,
			loadDurableContext: async (loaders) => {
				loaded.push(loaders);
				return { durable: { region: "eu" } };
			},
		};
		expect(await run.check(read)).toEqual({ allowed: true, code: "ALLOWED" });
		expect(loaded).toEqual([["tenant-region"]]);
		expect(h.state.errors).toEqual([]);
	});

	test("refuses malformed requests before any transaction and records nothing", async () => {
		const h = harness();
		const run = await h.boundRun();
		h.state.transactions = 0;
		for (const request of [
			undefined,
			{},
			{ resource, permission: "doc:*" },
			{ resource, permission: "space:read" },
			{ resource, permission: 1 },
			{ resource: { type: "space", id: "s" }, permission: "space:read" },
			{ resource: { type: "doc" }, permission: "doc:read" },
			{ resource, permission: "doc:read", field: undefined },
			{ resource, permission: "doc:read", field: "*" },
			{ resource, permission: "doc:read", tenantId: "t2" },
		])
			expect(await run.check(request as never)).toEqual({ allowed: false, code: "REFUSED" });
		h.state.epoch = "epoch-2";
		expect(await run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: false,
			code: "UNAVAILABLE",
		});
		expect(h.state.transactions).toBe(0);
		expect(h.state.events).toEqual([]);
	});

	test("a lease that closes during the check rolls back without an event or a report", async () => {
		const read = { resource, permission: "doc:read" };
		// Seal 1 locks the chain, seal 2 precedes the append, seal 3 precedes the commit.
		for (const closing of [1, 2, 3]) {
			const h = harness();
			const run = await h.boundRun();
			h.state.seals = 0;
			h.state.leaseEnd = T0 + 100;
			h.state.onSeal = (count) => {
				if (count === closing) h.state.now = T0 + 100;
			};
			expect(await run.check(read)).toEqual({ allowed: false, code: "UNAVAILABLE" });
			expect(h.state.seals).toBe(Math.max(closing, 2));
			expect(h.state.events).toEqual([]);
			expect(h.state.errors).toEqual([]);
		}
		// A refusal is no exception, whether it is reached before the chain is locked or after.
		for (const [refusal, seals] of [
			[{ missing: true }, 2],
			[{ allow: false }, 3],
		] as const)
			for (let closing = 1; closing <= seals; closing += 1) {
				const h = harness();
				const run = await h.boundRun();
				Object.assign(h.state, refusal, { seals: 0 });
				expect(await run.check(read)).toEqual({ allowed: false, code: "REFUSED" });
				expect(h.state.seals).toBe(seals);
				expect(h.state.events.splice(0)).toHaveLength(1);
				h.state.seals = 0;
				h.state.leaseEnd = T0 + 100;
				h.state.onSeal = (count) => {
					if (count === closing) h.state.now = T0 + 100;
				};
				expect(await run.check(read)).toEqual({ allowed: false, code: "UNAVAILABLE" });
				expect(h.state.events).toEqual([]);
				expect(h.state.errors).toEqual([]);
			}
		// A refusal reached before the lock dates its event with the gate's own instant.
		const h = harness();
		const run = await h.boundRun();
		h.state.seals = 0;
		h.state.missing = true;
		expect(await run.check(read)).toMatchObject({ code: "REFUSED" });
		expect(h.state.seals).toBe(2);
		expect(h.state.events).toHaveLength(1);
		// A real clock failure is still an internal error.
		const offline = new Error("clock offline");
		h.state.onSeal = () => {
			throw offline;
		};
		expect(await run.check(read)).toEqual({ allowed: false, code: "UNAVAILABLE" });
		expect(h.state.errors).toEqual([offline]);
	});

	test("the lease covers both the evaluation and the append, on the database clock", async () => {
		const start = T0 + 10;
		const end = T0 + 20;
		// The evaluation instant (seal 1) and the instant before the append (seal 2).
		for (const [evaluatedAt, gateAt, code] of [
			[start - 1, start, "UNAVAILABLE"],
			[start - 1, end - 1, "UNAVAILABLE"],
			[start, end, "UNAVAILABLE"],
			[end - 1, end, "UNAVAILABLE"],
			[start, end - 1, "ALLOWED"],
		] as const) {
			const h = harness();
			const run = await h.boundRun();
			// The application clock stays inside the lease, so only the database instants decide.
			Object.assign(h.state, { seals: 0, leaseStart: start, leaseEnd: end, appNow: start });
			h.state.onSeal = (count) => {
				h.state.now = count === 1 ? evaluatedAt : gateAt;
			};
			const decision = await run.check({ resource, permission: "doc:read" });
			expect({ evaluatedAt, gateAt, code: decision.code }).toEqual({ evaluatedAt, gateAt, code });
			expect(h.state.seals).toBe(code === "ALLOWED" ? 3 : 2);
			expect(h.state.events).toHaveLength(code === "ALLOWED" ? 1 : 0);
			expect(h.state.errors).toEqual([]);
		}
	});

	test("the strict check refuses a genuine lease for another tenant", async () => {
		const h = harness();
		const run = await h.started();
		const gateFor = async (tenant: string) => {
			const { source, now, application, environment, authoritySet } = h.attempts;
			const gate = await toRestoreEpochGate({
				source,
				now,
				authority: { application, environment, tenant, authoritySet },
			});
			if (!gate) throw new Error("Missing gate");
			return gate;
		};
		const errors: unknown[] = [];
		const checkWith = async (tenant: string, permission: string) =>
			h.dispatch.adapter.checkDelegatedStrict(
				delegatedCheckLoader(
					h.dispatch,
					{ tenantId: "t1", actor: agent },
					{
						resource,
						permission,
						dispatch: {
							grantId: run.runId,
							representedSubject: owner.actor,
							audience: AUDIENCE,
						},
					},
				),
				{
					restoreEpochGate: await gateFor(tenant),
					onInternalError: (error) => errors.push(error),
				},
			);
		h.state.seals = 0;
		// Neither a decision that would be allowed nor one that would be refused is made.
		for (const permission of ["doc:read", "doc:edit"])
			expect(await checkWith("t2", permission)).toEqual({ allowed: false, code: "UNAVAILABLE" });
		expect(h.state.seals).toBe(0);
		expect(h.state.events).toEqual([]);
		expect(await checkWith("t1", "doc:read")).toMatchObject({ allowed: true });
		expect(await checkWith("t1", "doc:edit")).toMatchObject({ code: "REFUSED" });
		expect(h.state.events).toHaveLength(2);
		expect(errors).toEqual([]);
	});

	test("the strict check accepts only a lease gate", async () => {
		const h = harness();
		h.state.transactions = 0;
		const { checkDelegatedStrict } = h.dispatch.adapter;
		const genuine = await toRestoreEpochGate({
			source: h.attempts.source,
			now: () => T0,
			authority: { application: "a", environment: "e", tenant: "t1", authoritySet: "s" },
		});
		if (!genuine) throw new Error("Missing gate");
		for (const restoreEpochGate of [{ ...genuine }, null as never])
			expect(
				await checkDelegatedStrict(
					() => {
						throw new Error("must not load");
					},
					{ restoreEpochGate },
				),
			).toEqual({ allowed: false, code: "UNAVAILABLE" });
		expect(h.state.transactions).toBe(0);
	});
});

describe("update and recover", () => {
	test("commit, replay and conflict by invocation, each with a recoverable handle", async () => {
		const h = harness();
		const run = await h.boundRun();
		const first = await run.update("i1", update);
		if (!first.ok || !first.attemptHandle) throw new Error("Missing handle");
		expect(first).toMatchObject({ status: "committed", receipt: { receiptId: "r1" } });
		expect(await run.update("i1", update)).toMatchObject({
			ok: true,
			status: "replayed",
			receipt: { receiptId: "r1" },
			attemptHandle: expect.any(String),
		});
		expect(await run.update("i1", { ...update, patch: { title: "other" } })).toEqual({
			ok: false,
			code: "CONFLICT",
			attemptHandle: expect.any(String),
		});
		expect(await run.update("i2", update)).toMatchObject({ status: "committed" });
		expect(await run.recover("i1", update, first.attemptHandle)).toEqual({
			status: "receipt",
			receipt: { receiptId: "r1" },
		});
		expect(await run.recover("i2", update, first.attemptHandle)).toEqual({ status: "unavailable" });
		expect(h.state.errors).toEqual([]);
	});

	test("a handle settles only the run that produced it", async () => {
		const h = harness();
		const left = await h.boundRun();
		const right = await h.boundRun({ idempotencyKey: "job-2" });
		h.state.write = async (token) => {
			throw new DelegatedWriteError("UNAVAILABLE", token);
		};
		const { attemptHandle } = await left.update("i1", update);
		if (!attemptHandle) throw new Error("Missing handle");
		h.state.write = undefined;
		expect(await right.recover("i1", update, attemptHandle)).toEqual({ status: "unavailable" });
		expect(await left.update("i1", update)).toMatchObject({ status: "committed" });
		expect(await left.recover("i1", update, attemptHandle)).toMatchObject({ status: "receipt" });
	});

	test("a cached run answers nothing after the restore epoch moves", async () => {
		const h = harness();
		const run = await h.boundRun();
		const { attemptHandle } = await run.update("i1", update);
		if (!attemptHandle) throw new Error("Missing handle");
		h.state.epoch = "epoch-2";
		expect(await run.check({ resource, permission: "doc:read" })).toEqual({
			allowed: false,
			code: "UNAVAILABLE",
		});
		expect(await run.update("i1", update)).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(await run.recover("i1", update, attemptHandle)).toEqual({ status: "unavailable" });
		expect(h.state.events).toEqual([]);
	});

	test("validate the closed update schema", async () => {
		const h = harness();
		const run = await h.boundRun();
		const first = await run.update("i0", update);
		if (!first.ok || !first.attemptHandle) throw new Error("Missing handle");
		const { patch: _patch, ...unpatched } = update;
		const malformed: unknown[] = [
			undefined,
			{ ...update, idempotencyKey: "mine" },
			{ ...update, resource: { ...resource, tenantId: "t1" } },
			{ ...update, resource: { type: "space", id: "s" } },
			{ ...update, action: "" },
			{ ...update, expectedVersion: 1 },
			{ ...update, patch: [] },
			{ ...update, patch: null },
			{ ...update, patch: { title: { nested: true } } },
			unpatched,
		];
		for (const value of malformed) {
			expect(await run.update("i1", value as RunUpdate)).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
			// The adapter answers for a malformed original, after its fences.
			expect(await run.recover("i0", value as RunUpdate, first.attemptHandle)).toEqual({
				status: "conflict",
			});
		}
		for (const invocationId of ["", "x".repeat(129), 1 as never]) {
			expect(await run.update(invocationId, update)).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
			expect(await run.recover(invocationId, update, first.attemptHandle)).toEqual({
				status: "unavailable",
			});
		}
		for (const handle of ["", "forged", "x".repeat(22_001), undefined, { toString: () => "x" }])
			expect(await run.recover("i0", update, handle as RunAttemptHandle)).toEqual({
				status: "unavailable",
			});
		// The adapter's own synchronous TypeError.
		expect(await run.update("i1", { ...update, patch: { unknown: 1 } })).toEqual({
			ok: false,
			code: "INVALID_REQUEST",
		});
		expect(h.state.errors).toEqual([]);
	});

	test("map write failures without leaking the server-side token", async () => {
		const h = harness();
		const run = await h.boundRun();
		for (const code of ["REFUSED", "CONFLICT", "OUTCOME_VOID", "UNAVAILABLE"] as const) {
			let token: string | undefined;
			h.state.write = async (issued) => {
				token = issued;
				throw new DelegatedWriteError(code, issued);
			};
			const failed = await run.update("i1", update);
			expect(failed).toEqual({ ok: false, code, attemptHandle: expect.any(String) });
			expect(JSON.stringify(failed)).not.toContain(token ?? "missing");
			h.state.write = async () => {
				throw new DelegatedWriteError(code);
			};
			expect(await run.update("i1", update)).toEqual({ ok: false, code });
		}
		expect(h.state.errors).toEqual([]);
		for (const error of [new Error("offline"), new TypeError("late")]) {
			h.state.write = async () => {
				throw error;
			};
			expect(await run.update("i1", update)).toEqual({ ok: false, code: "UNAVAILABLE" });
			expect(h.state.errors.splice(0)).toEqual([error]);
		}
	});

	test("a sealing failure changes neither the outcome nor its code, and names no token", async () => {
		const h = harness();
		const credential = await h.started();
		const tokens: string[] = [];
		const broken: AgentRunAuthority<Tx, Receipt>["sealAttempt"][] = [
			() => undefined,
			(_scope, token) => token,
			(_scope, token) => {
				throw Object.assign(new Error(`cannot seal ${token}`), { token, cause: { token } });
			},
		];
		for (const [index, seal] of broken.entries()) {
			const sealAttempt: typeof seal = (scope, token) => {
				tokens.push(token);
				return seal(scope, token);
			};
			const bound = await h.build({ authority: { ...h.authority, sealAttempt } }).bind(credential);
			if (!bound.ok) throw new Error(bound.code);
			const receipt = { receiptId: `r${index + 1}` };
			h.state.write = undefined;
			const results: unknown[] = [];
			for (const status of ["committed", "replayed"] as const) {
				const result = await bound.run.update(`s${index}`, update);
				expect(result).toEqual({ ok: true, status, receipt });
				results.push(result);
			}
			h.state.write = async (token) => {
				throw new DelegatedWriteError("REFUSED", token);
			};
			const failed = await bound.run.update(`s${index}`, update);
			expect(failed).toEqual({ ok: false, code: "REFUSED" });
			const reported = h.state.errors.splice(0);
			expect(reported).toHaveLength(3);
			for (const error of reported) {
				expect(error).toEqual(new Error("Agent run attempt could not be sealed"));
				expect(error).not.toHaveProperty("cause");
				expect(error).not.toHaveProperty("token");
			}
			expect(tokens).toHaveLength(3);
			const disclosed = inspect([...results, failed, ...reported], {
				depth: null,
				maxStringLength: null,
				showHidden: true,
			});
			for (const token of tokens.splice(0)) expect(disclosed.includes(token)).toBe(false);
		}
	});

	test("report unexpected writer failures", async () => {
		const h = harness();
		const credential = await h.started();
		const offline = new Error("writer offline");
		const bound = await h
			.build({
				authority: {
					...h.authority,
					writer: () => ({
						withManagedUpdate: () => {
							throw offline;
						},
						resolveOutcomeForIntent: async () => {
							throw offline;
						},
					}),
				},
			})
			.bind(credential);
		if (!bound.ok) throw new Error(bound.code);
		expect(await bound.run.update("i1", update)).toEqual({ ok: false, code: "UNAVAILABLE" });
		const working = await h.runs.bind(credential);
		if (!working.ok) throw new Error(working.code);
		const committed = await working.run.update("i1", update);
		if (!committed.attemptHandle) throw new Error("Missing handle");
		expect(await bound.run.recover("i1", update, committed.attemptHandle)).toEqual({
			status: "unavailable",
		});
		expect(h.state.errors).toEqual([offline, offline]);
	});
});

describe("internal failures behind an answered outcome", () => {
	test("reach onInternalError once, without the token", async () => {
		const h = harness();
		const run = await h.boundRun();
		const { attemptHandle } = await run.update("i1", update);
		if (!attemptHandle) throw new Error("Missing handle");
		const lost = new Error("connection reset");
		h.state.internal = lost;
		const failed = await run.update("i1", update);
		expect(failed).toEqual({
			ok: false,
			code: "UNAVAILABLE",
			attemptHandle: expect.any(String),
		});
		expect(h.state.errors.splice(0)).toEqual([lost]);
		expect(await run.recover("i1", update, attemptHandle)).toEqual({ status: "unavailable" });
		expect(h.state.errors).toEqual([lost]);
	});

	test("a throwing or absent callback changes no result", async () => {
		const h = harness();
		const credential = await h.started();
		h.state.internal = new Error("connection reset");
		let calls = 0;
		const throwing = h.build({
			onInternalError: () => {
				calls += 1;
				throw new Error("logger offline");
			},
		});
		const absent = createAgentRuns<Tx, unknown, Receipt>({
			authority: h.authority,
			verifyRun: (value) => value as VerifiedRun | undefined,
			maxRunTtlMs: TTL,
		});
		for (const runs of [throwing, absent]) {
			const bound = await runs.bind(credential);
			if (!bound.ok) throw new Error(bound.code);
			const failed = await bound.run.update("i1", update);
			expect(failed).toMatchObject({ ok: false, code: "UNAVAILABLE" });
			if (!failed.attemptHandle) throw new Error("Missing handle");
			expect(await bound.run.recover("i1", update, failed.attemptHandle)).toEqual({
				status: "unavailable",
			});
		}
		expect(calls).toBe(2);
		expect(h.state.errors).toEqual([]);
	});
});

describe("the admitted gate", () => {
	test("must be a genuine lease for the caller's tenant", async () => {
		const h = harness();
		const credential = await h.started();
		const { source, now, application, environment, authoritySet } = h.attempts;
		const gateFor = async (tenant: string) => {
			const gate = await toRestoreEpochGate({
				source,
				now,
				authority: { application, environment, tenant, authoritySet },
			});
			if (!gate) throw new Error("Missing gate");
			return gate;
		};
		const bindings: unknown[] = [];
		let admitRestoreEpoch = h.authority.admitRestoreEpoch;
		const runs = h.build({
			authority: { ...h.authority, admitRestoreEpoch: (tenant) => admitRestoreEpoch(tenant) },
			recordBinding: async (_tx, binding) => {
				bindings.push(binding);
			},
		});
		const bound = await runs.bind(credential);
		if (!bound.ok) throw new Error(bound.code);
		h.state.transactions = 0;
		// Both name the configured epoch, so only the tenant or the brand gives them away.
		const foreign = await gateFor("t2");
		const copied = { ...(await gateFor("t1")) };
		for (const gate of [foreign, copied]) {
			expect(gate.epoch).toBe(EPOCH);
			admitRestoreEpoch = async () => gate;
			for (const call of [
				() => runs.start(owner, mandate({ idempotencyKey: "job-2" })),
				() => runs.bind(credential),
				() => bound.run.check({ resource, permission: "doc:read" }),
			]) {
				expect(await call()).toMatchObject({ code: "UNAVAILABLE" });
				expect(h.state.errors.splice(0)).toEqual([
					new Error("Restore epoch gate does not belong to this tenant"),
				]);
			}
		}
		// An epoch that is unavailable or has moved is an expected answer, so it is not reported.
		h.state.epoch = "epoch-2";
		const moved = await gateFor("t1");
		for (const gate of [null, moved]) {
			admitRestoreEpoch = async () => gate;
			expect(await runs.bind(credential)).toEqual({ ok: false, code: "UNAVAILABLE" });
		}
		expect(h.state.errors).toEqual([]);
		expect(h.state.transactions).toBe(0);
		expect(bindings).toEqual([]);
		expect(h.state.events).toEqual([]);
		expect(await h.grants()).toHaveLength(1);
	});
});

describe("stop", () => {
	test("revokes for the owner only, repeatedly and across epochs", async () => {
		const h = harness();
		const run = refOf(await h.started());
		for (const value of [undefined, { ...run, agent }, { ...run, restoreEpoch: "" }, run.runId])
			expect(await h.runs.stop(owner, value as never)).toEqual({
				ok: false,
				code: "INVALID_REQUEST",
			});
		expect(await h.runs.stop({ ...owner, tenantId: "" }, run)).toMatchObject({
			code: "INVALID_REQUEST",
		});
		h.state.transactions = 0;
		for (const value of [
			{ ...run, tenantId: "t2" },
			{ ...run, audience: "other" },
		])
			expect(await h.runs.stop(owner, value)).toEqual({ ok: false, code: "REFUSED" });
		expect(h.state.transactions).toBe(0);
		expect(await h.runs.stop({ ...owner, actor: agent }, run)).toEqual({
			ok: false,
			code: "REFUSED",
		});
		expect(await h.runs.stop(owner, { ...run, runId: "missing" })).toEqual({
			ok: false,
			code: "REFUSED",
		});
		h.state.epoch = "epoch-2";
		expect(await h.runs.stop(owner, { ...run, restoreEpoch: "epoch-0" })).toEqual(STOPPED);
		expect(await h.runs.stop(owner, run)).toEqual(STOPPED);
		expect(await h.grants()).toMatchObject([{ status: "revoked" }]);
		h.state.onSeal = () => {
			throw new Error("clock offline");
		};
		expect(await h.runs.stop(owner, run)).toEqual({ ok: false, code: "UNAVAILABLE" });
		expect(h.state.errors).toHaveLength(1);
	});

	test("leaves the owner's other runs usable", async () => {
		const h = harness();
		const stopped = await h.started();
		const other = await h.boundRun({ idempotencyKey: "job-2" });
		const bound = await h.runs.bind(stopped);
		if (!bound.ok) throw new Error(bound.code);
		expect(await h.runs.stop(owner, refOf(stopped))).toEqual(STOPPED);
		const read = { resource, permission: "doc:read" };
		expect(await bound.run.check(read)).toEqual({ allowed: false, code: "REFUSED" });
		expect(await other.check(read)).toEqual({ allowed: true, code: "ALLOWED" });
	});
});

test("only the agent-run runtime derives a lookup key for an invocation key", async () => {
	const { runtime } = harness();
	const scope: AgentRunAttemptScope = {
		tenantId: "t1",
		actor: agent,
		representedSubject: owner.actor,
		audience: AUDIENCE,
		runId: "run",
		restoreEpoch: EPOCH,
		invocationId: "i1",
	};
	const identity = {
		tenantId: "t1",
		actor: agent,
		representedSubject: owner.actor,
		profile: "managed.update" as const,
		idempotencyKey: invokeKey(scope),
	};
	expect(() => delegatedLookupKey(identity)).toThrow(TypeError);
	const { handle } = await runtime.forInvocation(scope).prepare(EPOCH, update);
	expect(delegatedLookupKey(identity, isAgentRunKey)).toBe(handle.identity.lookupKey);
	expect(() =>
		delegatedLookupKey({ ...identity, idempotencyKey: SHORT_FORM }, isAgentRunKey),
	).toThrow(TypeError);
});
