import { describe, expect, test } from "bun:test";
import { useMonotonicClock } from "../src/grant-clock.js";
import {
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryApprovalStore,
	defineGuardrails,
	type GuardedCheckEvent,
	type GuardrailPolicy,
	type Guardrails,
	GuardrailsError,
} from "../src/index.js";
import { dataArray } from "../src/snapshot.js";
import {
	alice,
	assignment,
	authorizer,
	bob,
	loadedGrant,
	platform,
	prodDeploys,
	service,
	set,
} from "./support.js";

const read = { permission: "service:read", resource: service("x") } as const;
const deploy = { permission: "service:deploy", resource: service("production") } as const;

function lengthProxy(target: unknown[], length: unknown, later: unknown = length) {
	let reads = 0;
	return new Proxy(target, {
		getOwnPropertyDescriptor(source, key) {
			if (key !== "length") return Reflect.getOwnPropertyDescriptor(source, key);
			reads += 1;
			return {
				value: reads === 1 ? length : later,
				writable: true,
				enumerable: false,
				configurable: false,
			};
		},
	});
}

describe("arrays follow core's length rules", () => {
	test.each([
		["a string length", "1"],
		["an object length", { valueOf: (): number => 1 }],
		["a fractional length", 0.5],
		["a negative length", -1],
	])("%s is refused, by the wrapper as by core", (_name, length) => {
		const input = {
			subject: alice,
			principals: lengthProxy([platform], length),
			assignments: [assignment(alice)],
		};
		expect(authorizer.bind(input as never).check(read).allowed).toBe(false);
		expect(
			createGuardedAuthorizer(authorizer, createGuardrails(set()))
				.bind(input as never)
				.check(read).allowed,
		).toBe(false);
		expect(() => dataArray(lengthProxy([platform], length), 10)).toThrow("array length is invalid");
	});

	test("a length that changes between reads is refused", () => {
		expect(() => dataArray(lengthProxy([platform], 1, 0), 10)).toThrow("changed while it was read");
	});

	test("an oversized policy list is refused before its entries are enumerated", () => {
		let enumerated = false;
		const policies = new Proxy(new Array(1_000_000), {
			ownKeys(source) {
				enumerated = true;
				return Reflect.ownKeys(source);
			},
		});
		expect(() => defineGuardrails({ format: "rolebook.guardrails/1", policies })).toThrow(
			"allows at most 256 entries",
		);
		expect(enumerated).toBe(false);
	});
});

describe("grants", () => {
	const good = loadedGrant({
		requestId: "r",
		policyId: "prod-deploys",
		subject: alice,
		permission: "service:deploy",
		resource: { type: "service", id: "billing-api" },
		ancestors: service("production").ancestors,
		approvedBy: bob,
		expiresAt: "2999-01-01T00:00:00.000Z",
		readAt: "2026-01-01T00:00:00.000Z",
	});
	const input = {
		decision: { allowed: true, code: "ALLOWED" as const, reason: "", permission: "service:deploy" },
		subject: alice,
		principals: [platform],
		resource: service("production"),
		context: {},
	};
	const guardrails = createGuardrails(set(prodDeploys));

	test.each([
		["an empty approver", { approvedBy: { type: "", id: "" } }],
		["an approver ID that is too long", { approvedBy: { type: "user", id: "x".repeat(129) } }],
		["an unsafe approver type", { approvedBy: { type: "__proto__", id: "x" } }],
		["an empty request ID", { requestId: "" }],
	])("a grant with %s is ignored", (_name, patch) => {
		expect(guardrails.decide({ ...input, grants: [{ ...good, ...patch } as never] }).code).toBe(
			"APPROVAL_REQUIRED",
		);
	});

	test("a damaged grant does not hide a valid sibling", () => {
		const cyclic: Record<string, unknown> = { ...good };
		cyclic.self = cyclic;
		const getter = Object.defineProperty({ ...good }, "policyId", {
			get: () => "prod-deploys",
			enumerable: true,
		});
		for (const damaged of [cyclic, getter, { ...good, junk: () => 1 }])
			expect(guardrails.decide({ ...input, grants: [damaged as never, good] }).code).toBe(
				"APPROVED",
			);
	});
});

describe("tenants", () => {
	test("a queue cannot be built without a tenant", () => {
		const store = createMemoryApprovalStore();
		const guardrails = createGuardrails(set());
		expect(() => createApprovals({ store, guardrails } as never)).toThrow("non-empty tenant");
		expect(() => createApprovals({ store, guardrails, tenant: 7 } as never)).toThrow(
			"non-empty tenant",
		);
	});
});

describe("one clock", () => {
	test("grants are read at the store's time, not a slow node's", async () => {
		let storeNow = new Date("2026-11-05T10:00:00.000Z");
		const store = createMemoryApprovalStore({ clock: () => storeNow });
		const guardrails = createGuardrails(
			set({
				...prodDeploys,
				effect: {
					type: "requireApproval",
					approvers: [bob],
					requestTtlSeconds: 900,
					grantTtlSeconds: 60,
				},
			}),
		);
		const approvals = createApprovals({ store, guardrails, tenant: "acme" });
		const decision = createGuardedAuthorizer(authorizer, guardrails)
			.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
			.check({ permission: "service:deploy", resource: service("production") });
		const [request] = await approvals.request({ decision });
		await approvals.approve({ requestId: request?.id as string, actor: { subject: bob } });
		storeNow = new Date("2026-11-05T10:01:01.000Z");
		// The node still thinks it is 10:00, but the store's grant has expired.
		expect(await approvals.grantsFor(alice)).toEqual([]);
		const slow = createGuardedAuthorizer(authorizer, guardrails, {
			clock: () => new Date("2026-11-05T10:00:00.000Z"),
		}).bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] });
		expect(
			slow.check(
				{ permission: "service:deploy", resource: service("production") },
				{ grants: await approvals.grantsFor(alice) },
			).code,
		).toBe("APPROVAL_REQUIRED");
	});

	test("a policy edited while its request is being opened is refused under the lock", async () => {
		const second: GuardrailPolicy = { ...prodDeploys, id: "second" };
		let active: Guardrails = createGuardrails(set(prodDeploys, second));
		const store = createMemoryApprovalStore();
		const decision = createGuardedAuthorizer(authorizer, () => active)
			.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
			.check({ permission: "service:deploy", resource: service("production") });
		const rotating = {
			...store,
			open: async (...args: Parameters<typeof store.open>) => {
				const opened = await store.open(...args);
				active = createGuardrails(set(prodDeploys, { ...second, revision: 99 }));
				return opened;
			},
		};
		const approvals = createApprovals({
			store: rotating,
			guardrails: () => active,
			tenant: "acme",
		});
		const failure = await approvals.request({ decision }).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(GuardrailsError);
		expect((failure as GuardrailsError).code).toBe("APPROVAL_STALE");
		expect(store.size).toBe(1);
	});
});

describe("a host clock behind the store", () => {
	function approved() {
		let storeNow = new Date("2026-11-05T10:00:00.000Z");
		const store = createMemoryApprovalStore({ clock: () => storeNow });
		const guardrails = createGuardrails(
			set({
				...prodDeploys,
				effect: {
					type: "requireApproval",
					approvers: [bob],
					requestTtlSeconds: 900,
					grantTtlSeconds: 60,
				},
			}),
		);
		const approvals = createApprovals({ store, guardrails, tenant: "acme" });
		const binding = { subject: alice, principals: [platform], assignments: [assignment(alice)] };
		return {
			approvals,
			guardrails,
			binding,
			setStore: (at: string) => {
				storeNow = new Date(at);
			},
		};
	}

	test("never extends the original loaded grant past its store-time expiry", async () => {
		let mono = 1_000;
		const restore = useMonotonicClock(() => mono);
		try {
			const { approvals, guardrails, binding, setStore } = approved();
			const decision = createGuardedAuthorizer(authorizer, guardrails).bind(binding).check(deploy);
			const [request] = await approvals.request({ decision });
			await approvals.approve({ requestId: request?.id as string, actor: { subject: bob } });
			setStore("2026-11-05T10:00:30.000Z");
			const loaded = await approvals.grantsFor(alice);
			expect(loaded[0]?.readAt).toBe("2026-11-05T10:00:30.000Z");
			// The host is five minutes behind the store, and never catches up.
			const behind = createGuardedAuthorizer(authorizer, guardrails, {
				clock: () => new Date("2026-11-05T09:55:30.000Z"),
			}).bind(binding);
			expect(behind.check(deploy, { grants: loaded }).code).toBe("APPROVED");
			// Sixty seconds pass on the monotonic clock: the store's time is now 10:01:30, past the
			// 10:01:00 expiry, and the same loaded grant no longer counts.
			mono += 60_000;
			expect(behind.check(deploy, { grants: loaded }).code).toBe("APPROVAL_REQUIRED");
		} finally {
			restore();
		}
	});

	test("a grant that was copied or serialized has no load note and never counts", async () => {
		const { approvals, guardrails, binding } = approved();
		const decision = createGuardedAuthorizer(authorizer, guardrails).bind(binding).check(deploy);
		const [request] = await approvals.request({ decision });
		await approvals.approve({ requestId: request?.id as string, actor: { subject: bob } });
		const loaded = await approvals.grantsFor(alice);
		const check = createGuardedAuthorizer(authorizer, guardrails, {
			clock: () => new Date("2026-11-05T10:00:00.000Z"),
		}).bind(binding);
		expect(check.check(deploy, { grants: loaded }).code).toBe("APPROVED");
		const serialized = JSON.parse(JSON.stringify(loaded));
		expect(check.check(deploy, { grants: serialized }).code).toBe("APPROVAL_REQUIRED");
		expect(check.check(deploy, { grants: loaded.map((grant) => ({ ...grant })) }).code).toBe(
			"APPROVAL_REQUIRED",
		);
	});

	test("a host ahead of the store only expires a grant early", () => {
		const grant = loadedGrant({
			requestId: "r",
			policyId: "prod-deploys",
			subject: alice,
			permission: "service:deploy",
			resource: { type: "service", id: "billing-api" },
			ancestors: service("production").ancestors,
			approvedBy: bob,
			expiresAt: "2026-11-05T10:01:00.000Z",
			readAt: "2026-11-05T10:00:00.000Z",
		});
		const bind = { subject: alice, principals: [platform], assignments: [assignment(alice)] };
		const at = (time: string) =>
			createGuardedAuthorizer(authorizer, createGuardrails(set(prodDeploys)), {
				clock: () => new Date(time),
			})
				.bind(bind)
				.check(deploy, { grants: [grant] }).code;
		expect(at("2026-11-05T10:00:10.000Z")).toBe("APPROVED");
		expect(at("2026-11-05T10:02:00.000Z")).toBe("APPROVAL_REQUIRED");
	});
});

describe("grant capture has one work budget", () => {
	test("exhausting it fails the check closed", () => {
		const heavy = Array.from({ length: 400 }, () => ({
			requestId: "r",
			ancestors: Array.from({ length: 60 }, () => ({ type: "t", id: "x" })),
		}));
		const decision = createGuardrails(set(prodDeploys)).decide({
			decision: { allowed: true, code: "ALLOWED", reason: "", permission: "service:deploy" },
			subject: alice,
			principals: [platform],
			resource: service("production"),
			context: {},
			grants: heavy as never,
		});
		expect(decision.code).toBe("GUARDRAIL_ERROR");
	});
});

describe("approvals copy and recheck under the lock", () => {
	test("a reused pending request whose policy rotated during the open is refused", async () => {
		let active: Guardrails = createGuardrails(set(prodDeploys));
		const store = createMemoryApprovalStore();
		const approvals = createApprovals({ store, guardrails: () => active, tenant: "acme" });
		const decision = createGuardedAuthorizer(authorizer, () => active)
			.bind({ subject: alice, principals: [platform], assignments: [assignment(alice)] })
			.check(deploy);
		await approvals.request({ decision });
		const rotating = {
			...store,
			open: (...args: Parameters<typeof store.open>) => {
				active = createGuardrails(set({ ...prodDeploys, revision: 99 }));
				return store.open(...args);
			},
		};
		const racing = createApprovals({ store: rotating, guardrails: () => active, tenant: "acme" });
		active = createGuardrails(set(prodDeploys));
		const failure = await racing.request({ decision }).catch((error: unknown) => error);
		expect((failure as GuardrailsError).code).toBe("APPROVAL_STALE");
	});

	test("a query reused by the caller cannot change a lookup in flight", async () => {
		const store = createMemoryApprovalStore();
		const guardrails = createGuardrails(set(prodDeploys));
		const approvals = createApprovals({ store, guardrails, tenant: "acme" });
		for (const who of [alice, bob]) {
			const decision = createGuardedAuthorizer(authorizer, guardrails)
				.bind({ subject: who, principals: [platform], assignments: [assignment(who)] })
				.check(deploy);
			await approvals.request({ decision });
		}
		const query: { subject: { type: string; id: string }; status?: "pending" } = {
			subject: { ...alice },
			status: "pending",
		};
		const pending = approvals.list(query);
		query.subject = bob;
		query.subject.id = "bob";
		expect((await pending).map((row) => row.subject.id)).toEqual(["alice"]);
		const subject = { ...alice };
		const grants = approvals.grantsFor(subject);
		subject.id = "bob";
		expect(await grants).toEqual([]);
		expect(await approvals.list({ policyId: "prod-deploys", limit: 1 })).toHaveLength(1);
	});
});

describe("a supplied clock must be a function", () => {
	test("null fails allowed checks closed instead of using the host's", () => {
		expect(
			createGuardedAuthorizer(authorizer, createGuardrails(set()), { clock: null as never })
				.bind({ subject: alice, principals: [], assignments: [assignment(alice)] })
				.check(read).code,
		).toBe("GUARDRAIL_ERROR");
	});
});

describe("options and the clock", () => {
	test("a throwing recorder getter is no recorder, and a throwing clock getter fails closed", () => {
		const noRecorder = {
			get onDecision(): never {
				throw new Error("x");
			},
		};
		const bound = createGuardedAuthorizer(authorizer, createGuardrails(set()), noRecorder).bind({
			subject: alice,
			principals: [],
			assignments: [assignment(alice)],
		});
		expect(bound.check(read).allowed).toBe(true);
		const noClock = {
			get clock(): never {
				throw new Error("x");
			},
		};
		expect(
			createGuardedAuthorizer(authorizer, createGuardrails(set()), noClock)
				.bind({ subject: alice, principals: [], assignments: [assignment(alice)] })
				.check(read).code,
		).toBe("GUARDRAIL_ERROR");
	});

	test("a core denial is recorded at the host's time when the clock fails", () => {
		const events: GuardedCheckEvent[] = [];
		createGuardedAuthorizer(authorizer, createGuardrails(set()), {
			clock: () => {
				throw new Error("no time");
			},
			tenantId: "tenant",
			onDecision: (event) => {
				events.push(event);
			},
		})
			.bind({ subject: bob, principals: [], assignments: [] })
			.check(read);
		expect(events).toHaveLength(1);
		expect(events[0]?.decision.code).toBe("NOT_GRANTED");
		expect(Number.isFinite(Date.parse(events[0]?.at as string))).toBe(true);
	});

	test("a clock value changed during evaluation cannot break the check or its record", () => {
		const shared = new Date("2026-01-01T00:00:00.000Z");
		const inner = createGuardrails(set());
		const sneaky: Guardrails = {
			set: inner.set,
			decide: (input) => {
				shared.setTime(Number.NaN);
				return inner.decide(input);
			},
		};
		const events: GuardedCheckEvent[] = [];
		const bound = createGuardedAuthorizer(authorizer, sneaky, {
			clock: () => shared,
			tenantId: "tenant",
			onDecision: (event) => {
				events.push(event);
			},
		}).bind({ subject: alice, principals: [], assignments: [assignment(alice)] });
		expect(bound.check(read).allowed).toBe(true);
		expect(events[0]?.at).toBe("2026-01-01T00:00:00.000Z");
	});
});
