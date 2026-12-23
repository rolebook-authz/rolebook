import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createDelegationGrantService,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createMemoryDelegationGrantStore,
	checkDelegated,
	createDelegatedAttemptSealer,
	generateListingCursorKey,
	type DelegatedAttemptHandle,
	type DelegationGrantSession,
} from "@rolebook/sharing";
import { createAgentRunAttemptRuntime } from "@rolebook/sharing/internal/delegation";
import cases from "../../http/tests/fixtures/delegated-wire.json";
import { createSharingCore } from "../src/core.js";
import { createDelegatedDispatch } from "../src/index.js";
import { createFixture, owner, viewer, editor, TENANT } from "./fixture.js";
import { handlerFor, post } from "./harness.js";

test("authenticated delegated dispatch loads only trusted transaction facts and never downgrades", async () => {
	const service = createDelegationGrantService({
		receivingAudience: "app",
		registry: createDelegationFactRegistry({ version: "wire", entries: [] }),
		model: createDelegationGrantModel({
			delegableOperations: [{ profile: "check", permission: "doc:read" }],
		}),
	});
	const memory = createMemoryDelegationGrantStore(() => 5);
	const policy = definePolicy({
		resources: { doc: { actions: ["read"] } },
		roles: { reader: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
	});
	const resource = { type: "doc", id: "d" };
	const facts = {
		policy,
		eligible: async () => true,
		resolveAnchor: async () => ({ incarnationId: "i" }),
	};
	const fixture = createFixture();
	let offline = false;
	let omitWitness = false;
	let malformed: unknown;
	let reporterFailure: "sync" | "async" | undefined;
	let absent = false;
	const errors: unknown[] = [];
	const handler = handlerFor(fixture, {
		onInternalError: (error) => {
			errors.push(error);
			if (reporterFailure === "sync") throw new Error("report failed");
			if (reporterFailure === "async") return Promise.reject(new Error("report failed"));
		},
		delegatedDispatch: createDelegatedDispatch<DelegationGrantSession>({
			service,
			adapter: {
				checkDelegatedStrict: (load) => {
					if (malformed !== undefined) return Promise.resolve(malformed as never);
					if (offline) throw Error("unavailable");
					// JavaScript adapters may omit the optional wire witness.
					if (omitWitness) return Promise.resolve({ allowed: true, code: "ALLOWED" } as never);
					return memory.transaction(async (session) =>
						checkDelegated({ ...(await load(session)), session }),
					);
				},
			},
			transaction: (work) => {
				if (offline) throw Error("unavailable");
				return memory.transaction(work);
			},
			grantSession: async (tx) => tx,
			loadIssue: async () => facts,
			loadPolicy: async () => policy,
			loadCheck: async (_tx, ctx, ref) => {
				expect(ctx.tenantId).toBe(TENANT);
				expect(ctx.actor).toEqual(viewer);
				if (absent) return undefined;
				expect(ref).toEqual(resource);
				return {
					...facts,
					resource: trustedResource(ref, [], {}),
					incarnationId: "i",
					ancestry: [],
					loadPartyBinding: async (party) => ({
						subject: party,
						assignments:
							party.id === owner.id
								? [{ subject: party, role: "reader", scope: { resource, appliesTo: "self" } }]
								: [],
					}),
				};
			},
			protectedWriter: (ctx) => ({
				resolveOutcomeForIntent: async (token, intent) => {
					if (offline) throw Error("unavailable");
					expect(ctx.actor).toEqual(owner);
					expect(String(token)).toBe("token");
					expect(intent).toEqual({ doc: "d" });
					return { status: "unknown" };
				},
			}),
		}),
	});
	const call = async (op: string, body: unknown, actor = "owner") => {
		const res = await post(handler, actor, `sharing.delegated.${op}`, body);
		expect(res.status).toBe(200);
		return (await res.json()) as Record<string, unknown>;
	};
	const root = { ...cases.issueRoot.request, delegate: viewer };
	const { grantId, code } = await call("issueRoot", root);
	expect(code).toBe("APPLIED");
	expect(await call("issueRoot", root)).toEqual({ ok: true, grantId, code: "ALREADY_APPLIED" });
	const dispatch = { grantId, representedSubject: owner, audience: "app" };
	expect(
		await call("check", { resource, permission: "doc:read", dispatch }, "viewer"),
	).toMatchObject({ code: "ALLOWED" });
	expect(
		await call(
			"check",
			{ resource, permission: "doc:read", dispatch: { ...dispatch, audience: "elsewhere" } },
			"viewer",
		),
	).toEqual({ code: "REFUSED" });
	expect(
		await call(
			"issueChild",
			{ ...cases.issueChild.request, parentGrantId: grantId, delegate: editor },
			"viewer",
		),
	).toMatchObject({ code: "APPLIED" });
	expect(await call("narrow", { grantId, expectedRevision: 9, bounds: root.bounds })).toEqual({
		ok: false,
		code: "CONFLICT",
	});
	expect(await call("listGrants", { role: "issuer", limit: 200 })).toMatchObject({
		ok: true,
		grants: [{ id: grantId, issuer: owner }],
	});
	expect(await call("revoke", { grantId })).toMatchObject({ code: "APPLIED" });
	expect(await call("resolveOutcome", cases.resolveOutcome.request)).toEqual({ status: "unknown" });
	for (const [name, entry] of Object.entries(cases)) {
		const op = `sharing.delegated.${name}`;
		expect((await post(handlerFor(fixture), "owner", op, entry.request)).status).toBe(404);
		for (const key of ["actor", "tenantId", "receivingAudience", "voidIfAbsent"])
			expect((await post(handler, "owner", op, { ...entry.request, [key]: "spoof" })).status).toBe(
				400,
			);
	}
	expect(
		(
			await post(handler, "viewer", "sharing.delegated.check", {
				...cases.check.request,
				permission: "x".repeat(130),
			})
		).status,
	).toBe(400);
	expect(() => handlerFor(fixture, { delegatedDispatch: null as never })).toThrow(TypeError);
	expect(() => createDelegatedDispatch({} as never)).toThrow(TypeError);
	expect(() =>
		createSharingCore({ sharing: fixture.sharing, delegatedDispatch: 1 as never }),
	).toThrow(TypeError);
	absent = true;
	expect(await call("check", cases.check.request, "viewer")).toEqual({ code: "REFUSED" });
	expect(errors).toHaveLength(0);
	absent = false;
	omitWitness = true;
	expect(await call("check", cases.check.request, "viewer")).toEqual({ code: "ALLOWED" });
	offline = true;
	expect(await call("check", cases.check.request, "viewer")).toEqual({ code: "UNAVAILABLE" });
	expect(await call("issueRoot", root)).toEqual({ ok: false, code: "UNAVAILABLE" });
	expect(await call("resolveOutcome", cases.resolveOutcome.request)).toEqual({
		status: "unavailable",
	});
	expect(errors).toHaveLength(3);
	for (const failure of ["sync", "async"] as const) {
		reporterFailure = failure;
		for (malformed of [
			{ allowed: true, code: "ALLOWED", witness: {} },
			null,
			1,
			{},
			{ allowed: false, code: "ALLOWED" },
			{ allowed: true, code: "REFUSED" },
			{ allowed: true, code: "UNAVAILABLE" },
		]) {
			expect(await call("check", cases.check.request, "viewer")).toEqual({ code: "UNAVAILABLE" });
		}
	}
	await Bun.sleep(0);
	expect(errors).toHaveLength(17);
});

test("an agent run's key is malformed over HTTP and reaches no store method", async () => {
	const service = createDelegationGrantService({
		receivingAudience: "app",
		registry: createDelegationFactRegistry({ version: "wire", entries: [] }),
		model: createDelegationGrantModel({
			delegableOperations: [{ profile: "check", permission: "doc:read" }],
		}),
	});
	const policy = definePolicy({
		resources: { doc: { actions: ["read"] } },
		roles: { reader: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
	});
	const memory = createMemoryDelegationGrantStore(() => 5);
	const calls: string[] = [];
	const handler = handlerFor(createFixture(), {
		delegatedDispatch: createDelegatedDispatch<DelegationGrantSession>({
			service,
			adapter: { checkDelegatedStrict: () => Promise.reject(new Error("unused")) },
			transaction: memory.transaction,
			grantSession: async (tx) => {
				const { readWrite, claimWrite, readGrant, lockGrants, insertGrant } = tx;
				const recorded = (name: string, method: unknown) => ({
					[name]: (...args: unknown[]) => {
						calls.push(name);
						return Reflect.apply(method as (...args: unknown[]) => unknown, tx, args);
					},
				});
				return Object.assign(
					tx,
					...Object.entries({ readWrite, claimWrite, readGrant, lockGrants, insertGrant }).map(
						([name, method]) => recorded(name, method),
					),
				);
			},
			loadIssue: async () => ({
				policy,
				eligible: async () => true,
				resolveAnchor: async () => ({ incarnationId: "i" }),
			}),
			loadPolicy: async () => policy,
			loadCheck: async () => undefined,
			protectedWriter: () => ({ resolveOutcomeForIntent: async () => ({ status: "unknown" }) }),
		}),
	});
	const issue = (op: string, body: unknown) =>
		post(handler, "owner", `sharing.delegated.${op}`, body);
	const root = { ...cases.issueRoot.request, delegate: viewer };
	const child = { ...cases.issueChild.request, parentGrantId: "g", delegate: editor };
	const hex = "0a".repeat(32);
	// 137 characters: longer than the wire schema lets any idempotency key be.
	const runKey = `agrun.v1.${hex}${hex}`;
	for (const [op, body] of [
		["issueRoot", root],
		["issueChild", child],
	] as const) {
		const response = await issue(op, { ...body, idempotencyKey: runKey });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
	}
	expect(calls).toEqual([]);
	expect(memory.auditEvents()).toEqual([]);
	// The shorter form is an ordinary application key.
	const issued = await issue("issueRoot", { ...root, idempotencyKey: `agrun.v1.${hex}` });
	expect(issued.status).toBe(200);
	expect(await issued.json()).toMatchObject({ code: "APPLIED" });
	expect(calls).toEqual(expect.arrayContaining(["readWrite", "claimWrite", "insertGrant"]));
});

test("HTTP recovery opens neither an agent-run handle nor its inner token", async () => {
	const key = generateListingCursorKey();
	const authority = { application: "app", environment: "test", tenant: TENANT, authoritySet: "a" };
	const epoch = "epoch-1";
	const source = {
		admitLease: async () => ({
			authority,
			restoreEpoch: epoch,
			epochSequence: "1",
			generation: "1",
			observedAtMs: 0,
			expiresAtMs: 253402300799999,
		}),
	};
	const sealer = createDelegatedAttemptSealer({ key, source, authority, now: Date.now });
	const runtime = createAgentRunAttemptRuntime({ ...authority, key, source, now: Date.now });
	const scope = {
		tenantId: TENANT,
		actor: owner,
		representedSubject: viewer,
		audience: "app",
		runId: "run-1",
		restoreEpoch: epoch,
		invocationId: "turn-1",
	};
	const intent = { doc: "d" };
	const invocation = runtime.forInvocation(scope);
	const inner = (await invocation.prepare(epoch, intent)).token;
	const handle = runtime.sealAttempt(scope, inner);
	if (!handle) throw new Error("Missing agent-run handle");
	expect(await invocation.open(inner)).not.toBeNull();
	const generic = await sealer.issue(
		{
			tenantId: TENANT,
			actor: owner,
			representedSubject: viewer,
			profile: "managed.update",
			idempotencyKey: "generic",
		},
		intent,
	);
	if (!generic) throw new Error("Missing generic handle");

	const journalReads: string[] = [];
	const unused = () => Promise.reject(new Error("unused"));
	const handler = handlerFor(createFixture(), {
		delegatedDispatch: createDelegatedDispatch<DelegationGrantSession>({
			service: createDelegationGrantService({
				receivingAudience: "app",
				registry: createDelegationFactRegistry({ version: "wire", entries: [] }),
				model: createDelegationGrantModel({
					delegableOperations: [{ profile: "check", permission: "doc:read" }],
				}),
			}),
			adapter: { checkDelegatedStrict: unused },
			transaction: unused,
			grantSession: unused,
			loadIssue: unused,
			loadPolicy: unused,
			loadCheck: unused,
			protectedWriter: (context) => ({
				resolveOutcomeForIntent: async (token) => {
					const opened = await sealer.open(token as DelegatedAttemptHandle, context);
					if (!opened) return { status: "unavailable" };
					journalReads.push(opened.handle.identity.idempotencyKey);
					return { status: "void" };
				},
			}),
		}),
	});
	const resolve = async (attemptHandle: string) => {
		const body = { attemptHandle, intent };
		const response = await post(handler, "owner", "sharing.delegated.resolveOutcome", body);
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(await resolve(handle)).toEqual({ status: "unavailable" });
	expect(await resolve(inner)).toEqual({ status: "unavailable" });
	expect(journalReads).toEqual([]);
	// The same route does settle a generic attempt, so the refusals above are about the key.
	expect(await resolve(generic)).toEqual({ status: "void" });
	expect(journalReads).toEqual(["generic"]);
});
