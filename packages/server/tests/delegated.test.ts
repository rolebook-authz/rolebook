import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createDelegationGrantService,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createMemoryDelegationGrantStore,
	checkDelegated,
	type DelegationGrantSession,
} from "@rolebook/sharing";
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
