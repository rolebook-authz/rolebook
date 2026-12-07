import { afterEach, describe, expect, test } from "bun:test";
import { createAuthorizer } from "@rolebook/core";
import {
	ALICE,
	assignment,
	BOB,
	checkPath,
	cleanup,
	COMPILED_POLICY,
	envelope,
	item,
	ORG1,
	P1_REF,
	POLICY_DIGEST,
	send,
	setup,
	WS1,
} from "./helpers.js";

afterEach(cleanup);

describe("S01 completed decisions preserve Core's result", () => {
	test("an allowed check returns 200 ALLOWED with pinned policy and captured consistency", async () => {
		const harness = setup();
		const { status, body, response } = await send(harness, checkPath(), envelope());
		expect(status).toBe(200);
		expect(body).toEqual({
			kind: "decision",
			allowed: true,
			code: "ALLOWED",
			policy: { modelId: "model-main", policyGeneration: "policy-1", digest: POLICY_DIGEST },
			consistency: {
				kind: "captured_inputs",
				observedAtMs: harness.clock.wall,
				evaluatedAtMs: harness.clock.wall,
			},
			requestId: response.headers.get("x-request-id"),
		});
		expect(harness.calls).toHaveLength(1);
		const call = harness.calls[0];
		expect(call?.permission).toBe("project:read");
		expect(call?.scopeId).toBe("acme");
		expect(call?.actorId).toBe("svc-alice");
		expect(call?.policyDigest).toBe(POLICY_DIGEST);
		expect(call?.subject).toEqual(ALICE);
		expect(call?.resource).toEqual(P1_REF);
		expect("field" in (call as object)).toBe(false);
		expect("itemId" in (call as object)).toBe(false);
		expect(Object.isFrozen(call)).toBe(true);
	});

	test("an explicit deny is a completed 200 decision, not a no-decision", async () => {
		const harness = setup();
		harness.answer = () => ({
			assignments: [assignment(ALICE, "workspace_editor"), assignment(ALICE, "workspace_blocked")],
		});
		const { status, body } = await send(harness, checkPath(), envelope());
		expect(status).toBe(200);
		expect(body["kind"]).toBe("decision");
		expect(body["allowed"]).toBe(false);
		expect(body["code"]).toBe("EXPLICIT_DENY");
	});

	test("no applicable grant is NOT_GRANTED", async () => {
		const harness = setup();
		harness.answer = () => ({ assignments: [] });
		const { status, body } = await send(harness, checkPath(), envelope());
		expect(status).toBe(200);
		expect([body["allowed"], body["code"]]).toEqual([false, "NOT_GRANTED"]);
	});

	test("two conflicting scoped assignments deny, at different scopes too", async () => {
		const harness = setup();
		harness.answer = () => ({
			assignments: [
				assignment(ALICE, "workspace_editor", WS1, "descendants"),
				assignment(ALICE, "workspace_blocked", WS1, "self"),
				assignment(BOB, "workspace_blocked"),
			],
		});
		// The `self` deny applies only to ws1 itself, so the project read is allowed.
		const self = await send(harness, checkPath(), envelope());
		expect(self.body["code"]).toBe("ALLOWED");
		harness.answer = () => ({
			assignments: [
				assignment(ALICE, "workspace_blocked", WS1, "descendants"),
				assignment(ALICE, "workspace_editor", WS1, "descendants"),
			],
		});
		const conflict = await send(harness, checkPath(), envelope());
		expect(conflict.body["code"]).toBe("EXPLICIT_DENY");
	});

	test("a principal's assignment reaches the subject as in Core", async () => {
		const harness = setup();
		const team = { type: "team", id: "design" };
		harness.answer = () => ({
			principals: [team],
			assignments: [assignment(team, "workspace_editor")],
		});
		const { body } = await send(harness, checkPath(), envelope());
		expect(body["code"]).toBe("ALLOWED");
		harness.answer = () => ({ assignments: [assignment(team, "workspace_editor")] });
		const without = await send(harness, checkPath(), envelope());
		expect(without.body["code"]).toBe("NOT_GRANTED");
	});

	test("field rules stay Core-compatible", async () => {
		const harness = setup();
		const title = await send(
			harness,
			checkPath(),
			envelope(item({ action: "update", field: "title" })),
		);
		expect(title.body["code"]).toBe("ALLOWED");
		expect(harness.calls[0]?.field).toBe("title");
		const other = await send(
			harness,
			checkPath(),
			envelope(item({ action: "update", field: "secret" })),
		);
		expect(other.body["code"]).toBe("NOT_GRANTED");
		const wide = await send(harness, checkPath(), envelope(item({ action: "update" })));
		expect(wide.body["code"]).toBe("NOT_GRANTED");
	});

	test("every decision equals Core evaluated directly on the same facts", async () => {
		const harness = setup();
		const cases = [
			{
				action: "read",
				assignments: [assignment(ALICE, "workspace_editor")],
				attributes: { archived: false },
			},
			{
				action: "delete",
				assignments: [assignment(ALICE, "workspace_editor")],
				attributes: { archived: true },
			},
			{ action: "delete", assignments: [assignment(ALICE, "workspace_editor")], attributes: {} },
			{ action: "read", assignments: [assignment(ALICE, "workspace_blocked")], attributes: {} },
			{ action: "read", assignments: [assignment(BOB, "workspace_editor")], attributes: {} },
			{
				action: "read",
				assignments: [assignment(ALICE, "workspace_editor", ORG1, "descendants")],
				attributes: {},
			},
		];
		for (const entry of cases) {
			harness.answer = () => ({
				assignments: entry.assignments,
				resourceAttributes: entry.attributes,
			});
			const { body } = await send(harness, checkPath(), envelope(item({ action: entry.action })));
			const direct = createAuthorizer(COMPILED_POLICY)
				.bind({ subject: { ...ALICE }, assignments: entry.assignments as never })
				.check({
					permission: `project:${entry.action}`,
					resource: { ref: { ...P1_REF }, ancestors: [WS1, ORG1], attributes: entry.attributes },
				});
			if (
				direct.code === "ALLOWED" ||
				direct.code === "EXPLICIT_DENY" ||
				direct.code === "NOT_GRANTED"
			)
				expect([body["allowed"], body["code"]]).toEqual([direct.allowed, direct.code]);
			else expect(body).toMatchObject({ kind: "no_decision", error: "authority_invalid" });
		}
	});
});
