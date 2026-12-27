import { describe, expect, test } from "bun:test";
import {
	type ApprovalGrant,
	type ApprovalRequest,
	type Approvals,
	type ApprovalStore,
	createApprovals,
	createGuardrails,
	createMemoryApprovalStore,
	type GuardedDecision,
	type GuardrailPolicy,
	type Guardrails,
} from "@rolebook/guardrails";
import { tool } from "ai";
import { z } from "zod";
// The clock of the built package that the tests and the guard both load.
import { storeTimeOf, useMonotonicClock } from "../../guardrails/dist/grant-clock.js";
import { guardedToolApproval, guardTools } from "../src/index.js";
import {
	alice,
	authorizer,
	documentOf,
	documentRef,
	manager,
	records,
	sessionOf,
} from "./support.js";

const REGISTRY = Symbol.for("@rolebook/guardrails/matching-grants.v1");
const registry = globalThis as { [REGISTRY]?: unknown };
const entries = () => registry[REGISTRY] as WeakMap<object, unknown>;

const policy = (over: Partial<GuardrailPolicy> = {}): GuardrailPolicy => ({
	id: "reads",
	name: "Reads",
	status: "enforced",
	when: [{ field: "permission", operator: "isAnyOf", values: ["document:read"] }],
	effect: {
		type: "requireApproval",
		approvers: [manager],
		requestTtlSeconds: 60,
		grantTtlSeconds: 60,
	},
	...over,
});
const guardrailsOf = (over?: Partial<GuardrailPolicy>) =>
	createGuardrails({ format: "rolebook.guardrails/1", policies: [policy(over)] });

/** The two ways to look up grants: a queue as `createApprovals()` returns it, and a copy of it. */
const paths = [
	["registered", (queue: Approvals) => queue],
	["fallback", (queue: Approvals): Approvals => ({ ...queue })],
] as const;

/** A guarded read held for an approval, over a store that counts its calls. */
async function setup(wrap: (queue: Approvals) => Approvals = (queue) => queue) {
	const memory = createMemoryApprovalStore();
	const calls = { now: 0, list: 0, get: 0 };
	const during: Partial<Record<keyof typeof calls, () => void>> = {};
	const count = (name: keyof typeof calls) => {
		calls[name] += 1;
		during[name]?.();
	};
	const store: ApprovalStore = {
		...memory,
		now: async () => {
			count("now");
			return memory.now();
		},
		list: async (query) => {
			const rows = await memory.list(query);
			count("list");
			return rows;
		},
		get: async (id) => {
			count("get");
			return memory.get(id);
		},
	};
	let active = guardrailsOf();
	const decided: { grants: readonly ApprovalGrant[]; decision: GuardedDecision }[] = [];
	const guardrails = (): Guardrails => {
		const current = active;
		return {
			set: current.set,
			decide: (input) => {
				const decision = current.decide(input);
				decided.push({ grants: input.grants ?? [], decision });
				return decision;
			},
		};
	};
	const queue = wrap(createApprovals({ store, guardrails: () => active, tenant: "acme" }));
	const errors: unknown[] = [];
	const tools = guardTools(
		{
			read: tool({
				inputSchema: z.object({ id: z.string() }),
				execute: async ({ id }) => records[id] ?? null,
			}),
		},
		{
			authorizer,
			session: () => sessionOf(),
			guardrails,
			approvals: () => queue,
			onInternalError: (error) => errors.push(error),
			bindings: {
				read: {
					permission: "document:read",
					resource: ({ id }) => documentOf(id),
					output: { permission: "document:read", fields: ["id", "title"] },
				},
			},
		},
	);
	const read = async (call: { toolCallId?: string } = { toolCallId: "c1" }): Promise<unknown> => {
		try {
			return await (tools as any).read.execute({ id: "d1" }, { ...call, messages: [] });
		} catch (error) {
			return (error as { code?: unknown }).code;
		}
	};
	// The request that the first call opens has the reason of exactly that call.
	await guardedToolApproval(tools)({
		toolCall: { toolName: "read", toolCallId: "c1", input: { id: "d1" } },
		messages: [],
	} as never);
	const [request] = (await memory.list({
		tenant: "acme",
		at: new Date().toISOString(),
	})) as [ApprovalRequest];
	expect(request.reason).toContain("sha256:");

	/** Stores an approved request like the one of the call, except for `over`. */
	const approve = (id: string, over: Partial<ApprovalRequest> = {}) =>
		memory.open(
			id,
			() => ({
				...request,
				id,
				key: id,
				status: "approved",
				resolution: {
					by: manager,
					at: new Date().toISOString(),
					grantExpiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
				...over,
			}),
			() => false,
		);
	const approveOthers = async (count: number) => {
		for (let index = 0; index < count; index++)
			await approve(`other-${index}`, { reason: `call ${index}` });
	};
	const reset = () => {
		Object.assign(calls, { now: 0, list: 0, get: 0 });
		decided.length = 0;
	};
	reset();
	return {
		queue,
		calls,
		during,
		decided,
		errors,
		read,
		approve,
		approveOthers,
		reset,
		activate: (over: Partial<GuardrailPolicy>) => {
			active = guardrailsOf(over);
		},
	};
}
type World = Awaited<ReturnType<typeof setup>>;

const shown = { id: "d1", title: "Plan" };
const single = { now: 1, list: 1, get: 0 };
/** The decision that used the loaded grants: the first one is made before any are loaded. */
const loadedDecision = (world: World) => world.decided[1];

describe("store calls for one held call", () => {
	for (const live of [0, 1, 50, 500])
		test(`${live} live approvals take one read, not ${live} more`, async () => {
			const seed = async (world: World) => {
				// The oldest approval is this call's, so a serial search finds it last.
				if (live > 0) await world.approve("match");
				await world.approveOthers(live - 1);
			};
			const world = await setup();
			await seed(world);
			const expected = live > 0 ? shown : "APPROVAL_REQUIRED";
			expect(await world.read()).toEqual(expected);
			expect(world.calls).toEqual(single);
			expect(loadedDecision(world)?.grants.map((grant) => grant.requestId)).toEqual(
				live > 0 ? ["match"] : [],
			);

			// The public methods answer the same with a `get`, and its `now`, for each approval.
			const serial = await setup((queue) => ({ ...queue }));
			await seed(serial);
			expect(await serial.read()).toEqual(expected);
			expect(serial.calls).toEqual({ now: 1 + live, list: 1, get: live });
		});

	test("a call without a stable ID reads nothing", async () => {
		for (const [, wrap] of paths) {
			const world = await setup(wrap);
			await world.approve("match");
			for (const call of [{}, { toolCallId: "" }])
				expect(await world.read(call)).toBe("APPROVAL_REQUIRED");
			expect(world.calls).toEqual({ now: 0, list: 0, get: 0 });
		}
	});
});

describe("both lookups decide the same", () => {
	const cases: readonly (readonly [string, unknown, (world: World) => unknown])[] = [
		["an approval of this call", shown, (world) => world.approve("match")],
		[
			"several approvals of this call",
			shown,
			async (world) => {
				await world.approve("match-1");
				await world.approve("other", { reason: "another call" });
				await world.approve("match-2");
			},
		],
		[
			"another reason",
			"APPROVAL_REQUIRED",
			(world) => world.approve("other", { reason: "another call" }),
		],
		[
			"no reason",
			"APPROVAL_REQUIRED",
			(world) => world.approve("other", { reason: undefined as never }),
		],
		["another tenant", "APPROVAL_REQUIRED", (world) => world.approve("t", { tenant: "globex" })],
		["another user", "APPROVAL_REQUIRED", (world) => world.approve("u", { subject: manager })],
		[
			"another permission",
			"APPROVAL_REQUIRED",
			(world) => world.approve("p", { permission: "document:ping" }),
		],
		[
			"another record",
			"APPROVAL_REQUIRED",
			(world) => world.approve("r", { resource: documentRef("d2") }),
		],
		[
			"a rejected request",
			"APPROVAL_REQUIRED",
			(world) => world.approve("x", { status: "rejected" }),
		],
		[
			"an expired approval",
			"APPROVAL_REQUIRED",
			(world) =>
				world.approve("e", {
					resolution: {
						by: manager,
						at: new Date(0).toISOString(),
						grantExpiresAt: new Date(Date.now() - 1).toISOString(),
					},
				}),
		],
		[
			"a policy with another ID",
			"APPROVAL_REQUIRED",
			async (world) => {
				await world.approve("match");
				world.activate({ id: "renamed" });
			},
		],
		[
			"a policy with other terms, which keeps grants already given",
			shown,
			async (world) => {
				await world.approve("match");
				world.activate({ revision: 2 });
			},
		],
		[
			"a policy that now blocks",
			"REFUSED",
			async (world) => {
				await world.approve("match");
				world.during.list = () => world.activate({ effect: { type: "block" } });
			},
		],
		[
			"the oldest of 500 approvals",
			shown,
			async (world) => {
				await world.approve("match");
				await world.approveOthers(499);
			},
		],
		[
			"an approval behind 500 newer ones",
			"APPROVAL_REQUIRED",
			async (world) => {
				await world.approve("match");
				await world.approveOthers(500);
			},
		],
	];
	for (const [name, expected, prepare] of cases)
		test(name, async () => {
			const seen = [];
			for (const [path, wrap] of paths) {
				const world = await setup(wrap);
				await prepare(world);
				expect(await world.read()).toEqual(expected);
				expect(world.errors).toEqual([]);
				if (path === "registered") expect(world.calls).toEqual(single);
				const { grants, decision } = loadedDecision(world) as World["decided"][number];
				for (const grant of grants) {
					// The very objects the queue loaded, not copies of them.
					expect(Object.isFrozen(grant)).toBe(true);
					expect(storeTimeOf(grant)).toBeNumber();
					expect("reason" in grant).toBe(false);
				}
				seen.push({
					ids: grants.map((grant) => [grant.requestId, grant.policyId, grant.permission]),
					code: decision.code,
					allowed: decision.allowed,
				});
			}
			expect(seen[0]).toEqual(seen[1] as (typeof seen)[number]);
		});

	test("an approval that expires while it is loaded does not count", async () => {
		for (const [, wrap] of paths)
			for (const step of ["now", "list"] as const) {
				let mono = 0;
				const restore = useMonotonicClock(() => mono);
				try {
					const world = await setup(wrap);
					await world.approve("match");
					expect(await world.read()).toEqual(shown);
					world.reset();
					world.during[step] = () => {
						mono += 61_000;
					};
					expect(await world.read()).toBe("APPROVAL_REQUIRED");
					// The grant was found and handed over, and the final decision refused it.
					expect(loadedDecision(world)?.grants).toHaveLength(1);
				} finally {
					restore();
				}
			}
	});

	test("a store that fails stops the call", async () => {
		for (const [, wrap] of paths)
			for (const step of ["now", "list"] as const) {
				const world = await setup(wrap);
				await world.approve("match");
				world.during[step] = () => {
					throw new Error("store down");
				};
				expect(await world.read()).toBe("UNAVAILABLE");
				expect(world.errors).toEqual([new Error("store down")]);
				expect(world.decided).toHaveLength(1);
			}
	});
});

describe("a queue without a usable registration uses its public methods", () => {
	const answersSerially = async (world: World) => {
		await world.approve("match");
		await world.approveOthers(2);
		world.reset();
		expect(await world.read()).toEqual(shown);
		expect(world.calls).toEqual({ now: 4, list: 1, get: 3 });
		expect(world.errors).toEqual([]);
	};

	test.each<[string, (queue: Approvals) => Approvals]>([
		["a proxy", (queue) => new Proxy(queue, {})],
		["a spread copy", (queue) => ({ ...queue })],
		["a child object", (queue) => Object.create(queue)],
		[
			"a custom queue",
			(queue) => ({
				canApprove: queue.canApprove,
				request: (input) => queue.request(input),
				approve: (input) => queue.approve(input),
				reject: (input) => queue.reject(input),
				cancel: (input) => queue.cancel(input),
				get: (id) => queue.get(id),
				list: (query) => queue.list(query),
				grantsFor: (subject) => queue.grantsFor(subject),
			}),
		],
	])("%s", async (_name, wrap) => {
		await answersSerially(await setup(wrap));
	});

	test("a wrapper's own rules still apply", async () => {
		const asked: unknown[] = [];
		const world = await setup((queue) => ({
			...queue,
			grantsFor: async (subject) => {
				asked.push(subject);
				return [];
			},
		}));
		await world.approve("match");
		expect(await world.read()).toBe("APPROVAL_REQUIRED");
		expect(asked).toContainEqual({ type: alice.type, id: alice.id });
		expect(world.calls).toEqual({ now: 0, list: 0, get: 0 });
	});

	const load = async () => {
		throw new Error("an unusable entry was called");
	};
	test.each<[string, unknown]>([
		["no entry", undefined],
		["a null entry", null],
		["an entry that is not an object", "load"],
		["an entry that is a function", Object.assign(() => {}, { version: 1, load })],
		["another version", { version: 2, load }],
		["a version of another type", { version: "1", load }],
		["no version", { load }],
		["no load function", { version: 1, load: "load" }],
	])("%s", async (_name, entry) => {
		const world = await setup();
		entries().set(world.queue, entry);
		await answersSerially(world);
	});

	test.each<[string, unknown]>([
		["no table, as with an older guardrails package", undefined],
		["a table that is not a WeakMap", { get: () => ({ version: 1, load }) }],
	])("%s", async (_name, table) => {
		const world = await setup();
		const original = registry[REGISTRY];
		expect(original).toBeInstanceOf(WeakMap);
		try {
			registry[REGISTRY] = table;
			await answersSerially(world);
		} finally {
			registry[REGISTRY] = original;
		}
		world.reset();
		expect(await world.read()).toEqual(shown);
		expect(world.calls).toEqual(single);
	});
});
