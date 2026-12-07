import { afterEach, describe, expect, test } from "bun:test";
import type { AuthorityLoadResult } from "../src/index.js";
import {
	checkPath,
	cleanup,
	deferred,
	documentObject,
	envelope,
	HEADER,
	p1,
	POLICY_DIGEST,
	POLICY_DOC,
	batchEnvelope,
	batchPath,
	item,
	send,
	setup,
	sleep,
	until,
	type Answer,
	type Harness,
} from "./helpers.js";

afterEach(cleanup);

async function refusal(body: unknown): Promise<{ status: number; error: unknown }> {
	const harness = setup();
	const result = await send(harness, checkPath(), body);
	expect(harness.calls).toHaveLength(0);
	return { status: result.status, error: result.body["error"] };
}

describe("S04 model, freshness and profile selection never fall back", () => {
	test("a requested revision or any other model kind is unsupported_model", async () => {
		for (const model of [
			{ kind: "revision", revision: "policy-0" },
			{ kind: "revision" },
			{ kind: "Current" },
			{ kind: "latest", extra: [1, 2] },
		])
			expect(await refusal({ ...envelope(), model })).toEqual({
				status: 400,
				error: "unsupported_model",
			});
	});

	test("at_least, checkpoint and other freshness kinds are unsupported_freshness", async () => {
		for (const freshness of [
			{ kind: "at_least", observedAtMs: 1 },
			{ kind: "checkpoint", token: "abc" },
			{ kind: "fully_consistent" },
		])
			expect(await refusal({ ...envelope(), freshness })).toEqual({
				status: 400,
				error: "unsupported_freshness",
			});
	});

	test("missing or non-string discriminants and extra fields are malformed_input", async () => {
		for (const body of [
			{ ...envelope(), model: {} },
			{ ...envelope(), model: { kind: 1 } },
			{ ...envelope(), model: "current" },
			{ ...envelope(), freshness: { kind: null } },
			{ ...envelope(), model: { kind: "current", revision: "x" } },
			{ ...envelope(), freshness: { kind: "captured_inputs", maxAgeMs: 1 } },
			{ ...envelope(), unknown: true },
			{ ...envelope(), contract: 1 },
			{ ...envelope(), scalarProfile: null },
			[envelope()],
			"envelope",
		])
			expect(await refusal(body)).toEqual({ status: 400, error: "malformed_input" });
	});

	test("well-typed unknown profiles are unsupported_profile, before model and extras", async () => {
		for (const body of [
			{ ...envelope(), contract: "rolebook/decision-service/v2" },
			{ ...envelope(), semanticProfile: "rolebook/core-v5" },
			{ ...envelope(), scalarProfile: "rolebook/scalars-p2/v1" },
			{
				...envelope(),
				contract: "rolebook/decision-contract/v1",
				model: { kind: "revision" },
				x: 1,
			},
		])
			expect(await refusal(body)).toEqual({ status: 400, error: "unsupported_profile" });
	});

	test("model is checked before freshness, and both before the closed shape", async () => {
		expect(
			await refusal({ ...HEADER, model: { kind: "revision" }, freshness: { kind: "at_least" } }),
		).toEqual({ status: 400, error: "unsupported_model" });
		expect(
			await refusal({ ...HEADER, freshness: { kind: "at_least" }, check: 1, extra: 2 }),
		).toEqual({
			status: 400,
			error: "unsupported_freshness",
		});
	});
});

describe("S04 registry generations", () => {
	test("a registry swap before the final response refuses the whole request, even after an allow", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = () => gate.promise;
		const pending = send(harness, checkPath(), envelope());
		await until(() => harness.calls.length === 1);
		// Identical content: the records still get new identities, so the capture is invalid.
		harness.service.replaceRegistry(harness.registry());
		const input = harness.calls[0];
		gate.resolve({
			kind: "complete",
			bytes: p1(documentObject(input as never, {}, harness.clock)),
		});
		const { status, body } = await pending;
		expect(status).toBe(503);
		expect(body["error"]).toBe("configuration_changed");
		// A new request is served normally by the new registry.
		harness.answer = () => ({});
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("a diagnostic callback that replaces the registry in the final stage refuses the whole batch", async () => {
		let replacements = 0;
		const holder: { harness?: Harness } = {};
		const harness = setup({
			onDiagnostic: (event) => {
				if (event.category !== "freshness_final" || holder.harness === undefined) return;
				replacements++;
				holder.harness.service.replaceRegistry(holder.harness.registry());
			},
		});
		holder.harness = harness;
		const late = deferred<AuthorityLoadResult>();
		harness.answer = (input): Answer => (input.itemId === "late" ? late.promise : {});
		const pending = send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "early", check: item() },
				{ id: "late", check: item() },
			]),
		);
		await until(() => harness.calls.length === 2);
		await sleep(5);
		// Wall time only: "early" becomes stale at the final stage, "late" is observed fresh.
		harness.clock.wall += 6000;
		late.resolve({
			kind: "complete",
			bytes: p1(documentObject(harness.calls[1] as never, {}, harness.clock)),
		});
		const { status, body } = await pending;
		expect(replacements).toBe(1);
		expect([status, body["kind"], body["error"]]).toEqual([
			503,
			"no_decision",
			"configuration_changed",
		]);
	});

	test("a replaced load callback on the same provider object is a changed configuration", async () => {
		const harness = setup();
		const provider = harness.provider as { load: unknown };
		const original = provider.load;
		provider.load = async () => ({ kind: "not_found" as const });
		try {
			// Same provider object, same generation, different captured callback: refused.
			expect(() => harness.service.replaceRegistry(harness.registry())).toThrow(/generation/);
			// Under a new generation the new callback is accepted and is what runs.
			harness.service.replaceRegistry(
				harness.registry({
					// Both scopes share the provider object, so both need a new generation.
					scopes: [
						harness.scope("acme", { generation: "acme-gen-2" }),
						harness.scope("globex", { generation: "globex-gen-2" }),
					],
				}),
			);
			const { status, body } = await send(harness, checkPath(), envelope());
			expect([status, body["error"]]).toEqual([403, "subject_or_resource_unavailable"]);
		} finally {
			provider.load = original;
		}
		// Restoring the original callback under the original generation is identical again.
		harness.service.replaceRegistry(harness.registry());
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("source data changes behind an unchanged provider never need a new generation", async () => {
		const harness = setup();
		harness.answer = () => ({ assignments: [] });
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("NOT_GRANTED");
		harness.service.replaceRegistry(harness.registry());
		harness.answer = () => ({});
		expect((await send(harness, checkPath(), envelope())).body["code"]).toBe("ALLOWED");
	});

	test("replacing only another scope still invalidates every captured request", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = () => gate.promise;
		const pending = send(harness, checkPath(), envelope());
		await until(() => harness.calls.length === 1);
		harness.service.replaceRegistry(
			harness.registry({
				scopes: [harness.scope("acme"), harness.scope("globex", { generation: "globex-gen-2" })],
			}),
		);
		gate.resolve({ kind: "not_found" });
		expect((await pending).body["error"]).toBe("configuration_changed");
	});

	test("removing the scope makes new requests forbidden", async () => {
		const harness = setup();
		harness.service.replaceRegistry({ grants: [], scopes: [harness.scope("globex")] });
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([403, "forbidden"]);
	});

	test("a failed replacement preserves the old registry", async () => {
		const harness = setup();
		expect(() =>
			harness.service.replaceRegistry({
				grants: [],
				scopes: [harness.scope("acme"), harness.scope("acme")],
			}),
		).toThrow(TypeError);
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("same digest with different version metadata does not bypass generation", async () => {
		const harness = setup();
		const relabelled = p1({ ...POLICY_DOC, version: "4.0.1" });
		// Reusing the policy generation for different bytes is refused, even though the digest matches.
		expect(() =>
			harness.service.replaceRegistry(
				harness.registry({
					scopes: [
						harness.scope("acme", { generation: "acme-gen-2", policyP1: relabelled }),
						harness.scope("globex"),
					],
				}),
			),
		).toThrow(/policyGeneration/);
		// Under a new policy generation it is accepted; the response names the new generation.
		harness.service.replaceRegistry(
			harness.registry({
				scopes: [
					harness.scope("acme", {
						generation: "acme-gen-2",
						policyGeneration: "policy-2",
						policyP1: relabelled,
					}),
					harness.scope("globex"),
				],
			}),
		);
		const { body } = await send(harness, checkPath(), envelope());
		expect(body["policy"]).toEqual({
			modelId: "model-main",
			policyGeneration: "policy-2",
			digest: POLICY_DIGEST,
		});
		// A document pinned to the old generation is refused even though the digest is equal.
		harness.answer = () => ({
			patch: (document) => {
				document["policyGeneration"] = "policy-1";
			},
		});
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("authority_invalid");
	});

	test("reusing a generation with changed configuration is refused; identical reuse is accepted", async () => {
		const harness = setup();
		expect(() =>
			harness.service.replaceRegistry(
				harness.registry({
					scopes: [harness.scope("acme", { maxFactAgeMs: 10 }), harness.scope("globex")],
				}),
			),
		).toThrow(/generation/);
		expect(() =>
			harness.service.replaceRegistry(
				harness.registry({
					scopes: [harness.scope("acme", { modelId: "model-other" }), harness.scope("globex")],
				}),
			),
		).toThrow(TypeError);
		expect(() =>
			harness.service.replaceRegistry(
				harness.registry({
					scopes: [
						harness.scope("acme", { provider: { load: async () => ({ kind: "not_found" }) } }),
						harness.scope("globex"),
					],
				}),
			),
		).toThrow(/generation/);
		harness.service.replaceRegistry(harness.registry());
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("a retired policy cannot be resurrected under its old generation names", async () => {
		const harness = setup();
		const changed = p1({
			...POLICY_DOC,
			roles: {
				...POLICY_DOC.roles,
				workspace_blocked: {
					scope: "workspace",
					rules: [{ effect: "deny", permission: "project:update" }],
				},
			},
		});
		expect(() =>
			harness.service.replaceRegistry(
				harness.registry({
					scopes: [
						harness.scope("acme", { generation: "acme-gen-9", policyP1: changed }),
						harness.scope("globex"),
					],
				}),
			),
		).toThrow(/policyGeneration/);
		// The history survives removal of the scope.
		harness.service.replaceRegistry({ grants: [], scopes: [harness.scope("globex")] });
		expect(() =>
			harness.service.replaceRegistry({
				grants: [],
				scopes: [harness.scope("acme", { policyP1: changed })],
			}),
		).toThrow(TypeError);
	});
});
