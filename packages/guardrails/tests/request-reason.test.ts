import { describe, expect, test } from "bun:test";
import {
	type ApprovalRequest,
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryApprovalStore,
	type GuardrailPolicy,
	type Guardrails,
	GuardrailsError,
} from "../src/index.js";
import { alice, assignment, authorizer, platform, prodDeploys, service, set } from "./support.js";

const second: GuardrailPolicy = { ...prodDeploys, id: "second" };

/** A decision that misses two approvals, and a queue whose every open waits for `beforeOpen`. */
function setup(beforeOpen: (open: number) => void) {
	let active: Guardrails = createGuardrails(set(prodDeploys, second));
	const store = createMemoryApprovalStore();
	const decision = createGuardedAuthorizer(authorizer, () => active)
		.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
		.check({ permission: "service:deploy", resource: service("production") });
	expect(decision.approvals).toHaveLength(2);
	const { promise: released, resolve: release } = Promise.withResolvers<undefined>();
	const { promise: waiting, resolve: reached } = Promise.withResolvers<undefined>();
	let opens = 0;
	const slow = {
		...store,
		open: async (...args: Parameters<typeof store.open>) => {
			opens += 1;
			reached(undefined);
			await released;
			beforeOpen(opens);
			return store.open(...args);
		},
	};
	const queue = (over: typeof store) =>
		createApprovals({ store: over, guardrails: () => active, tenant: "acme" });
	return {
		store,
		decision,
		direct: queue(store),
		slow: queue(slow),
		waiting,
		release: () => release(undefined),
		activate: (...policies: GuardrailPolicy[]) => {
			active = createGuardrails(set(...policies));
		},
	};
}

/** An input whose `reason` can change, and which counts how often it is read. */
function changing(decision: ReturnType<typeof setup>["decision"], first: string | undefined) {
	const state = { reason: first, reads: 0 };
	const input = {
		decision,
		get reason() {
			state.reads += 1;
			return state.reason;
		},
	};
	return { state, input: input as { decision: typeof decision; reason?: string } };
}

const reasons = (requests: readonly ApprovalRequest[]) =>
	requests.map((request) => (Object.hasOwn(request, "reason") ? request.reason : "(none)"));

describe("the reason of a request is read once, before any wait", () => {
	test.each([
		["a text", "ship the fix", "ship the fix"],
		["an empty text", "", "(none)"],
		["no reason", undefined, "(none)"],
	])("%s is kept on every created request", async (_name, first, expected) => {
		const world = setup((open) => {
			state.reason = `changed before open ${open}`;
		});
		const { state, input } = changing(world.decision, first);
		const pending = world.slow.request(input);
		await world.waiting;
		state.reason = "changed while waiting";
		world.release();
		const requests = await pending;
		expect(requests.map((request) => request.policyId)).toEqual(["prod-deploys", "second"]);
		expect(reasons(requests)).toEqual([expected, expected]);
		expect(reasons(await world.direct.list())).toEqual([expected, expected]);
		expect(state.reads).toBe(1);
	});

	test("a pending request that is reused keeps its own reason", async () => {
		const world = setup(() => {
			state.reason = "changed";
		});
		const { state, input } = changing(world.decision, "new reason");
		world.activate(prodDeploys);
		const [approval] = world.decision.approvals ?? [];
		const [existing] = await world.direct.request({
			decision: { ...world.decision, approvals: approval ? [approval] : [] },
			reason: "first reason",
		});
		world.activate(prodDeploys, second);
		world.release();
		const requests = await world.slow.request(input);
		expect(requests[0]).toEqual(existing as ApprovalRequest);
		expect(reasons(requests)).toEqual(["first reason", "new reason"]);
		expect(world.store.size).toBe(2);
		expect(state.reads).toBe(1);
	});

	test("a policy edited while the open waits is still refused", async () => {
		const world = setup(() => {});
		const { input } = changing(world.decision, "ship the fix");
		const pending = world.slow.request(input).catch((error: unknown) => error);
		await world.waiting;
		world.activate({ ...prodDeploys, revision: 99 }, second);
		world.release();
		const failure = await pending;
		expect(failure).toBeInstanceOf(GuardrailsError);
		expect((failure as GuardrailsError).code).toBe("APPROVAL_STALE");
		expect(world.store.size).toBe(0);
	});

	test("a stale decision is refused before its reason is read", async () => {
		const world = setup(() => {});
		const { state, input } = changing(world.decision, "ship the fix");
		world.activate(prodDeploys);
		await expect(world.slow.request(input)).rejects.toMatchObject({ code: "APPROVAL_STALE" });
		expect(state.reads).toBe(0);
	});
});
