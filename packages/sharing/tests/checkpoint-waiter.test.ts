import { describe, expect, test } from "bun:test";
import type { CheckpointContext, CheckpointPayload } from "../src/checkpoint-contract.js";
import {
	createCheckpointWaiter,
	type CheckpointWaiterClock,
	type CheckpointWaiterOptions,
} from "../src/checkpoint-waiter.js";
const context: CheckpointContext = {
	issuer: "issuer",
	audience: "service",
	authority: {
		application: "app",
		environment: "prod",
		tenant: "tenant",
		authoritySet: "primary",
		restoreEpoch: "epoch",
	},
	principal: { type: "user", id: "alice" },
	operationScope: {
		kind: "resource",
		resourceType: "document",
		resourceId: "doc",
		incarnation: "first",
	},
	profile: "local-authority-v1",
};
const payload = (ctx = context): CheckpointPayload => ({
	...ctx,
	schema: 1,
	checkpointId: "AAAAAAAAAAAAAAAAAAAAAA",
	issuedAtMs: 1000,
	expiresAtMs: 2000,
	floors: [{ domain: "policy", scope: { kind: "authorityPolicy" }, revision: "9007199254740993" }],
});
const request = (ctx = context, waitMs = 100) => ({
	checkpoint: "test-token",
	context: ctx,
	waitMs,
});
const flush = async () => {
	for (let i = 0; i < 30; i++) await Promise.resolve();
};
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
class Clock implements CheckpointWaiterClock {
	time = 0;
	next = 0;
	timers = new Map<number, { at: number; fn: () => void }>();
	now = () => this.time;
	setTimeout = (fn: () => void, ms: number) => {
		const id = ++this.next;
		this.timers.set(id, { at: this.time + ms, fn });
		return id;
	};
	clearTimeout = (id: unknown) => {
		this.timers.delete(id as number);
	};
	async advance(ms: number) {
		const end = this.time + ms;
		while (true) {
			const row = [...this.timers]
				.filter(([, t]) => t.at <= end)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!row) break;
			this.time = row[1].at;
			this.timers.delete(row[0]);
			row[1].fn();
			await flush();
		}
		this.time = end;
		await flush();
	}
}
function fixture(extra: Partial<CheckpointWaiterOptions> = {}) {
	const clock = new Clock();
	let validations = 0,
		probes = 0;
	const waiter = createCheckpointWaiter({
		clock,
		verifier: {
			verify: async ({ expected }) => {
				validations++;
				return { status: "ok", value: payload(expected) };
			},
		},
		probe: async () => {
			probes++;
			return { status: "met" };
		},
		...extra,
	});
	return { clock, waiter, counts: () => ({ validations, probes }) };
}
describe("checkpoint admission waiter", () => {
	test("success is only admission and revalidates after probe", async () => {
		const f = fixture();
		expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
		expect(f.counts()).toEqual({ validations: 2, probes: 1 });
		expect(f.clock.timers.size).toBe(0);
	});
	test("zero wait permits a single unmet attempt without sleeping", async () => {
		const f = fixture({ probe: async () => ({ status: "unmet" }) });
		expect(await f.waiter.run(request(context, 0))).toEqual({
			status: "unavailable",
			reason: "unmet_floor",
		});
		expect(f.counts().validations).toBe(1);
		expect(f.clock.timers.size).toBe(0);
	});
	test("one deadline covers verification and all polls", async () => {
		let n = 0;
		const f = fixture({
			pollMs: 25,
			probe: async () => {
				n++;
				return { status: "unmet" };
			},
		});
		const work = f.waiter.run(request(context, 100));
		await flush();
		await f.clock.advance(100);
		expect(await work).toEqual({ status: "unavailable", reason: "deadline_exceeded" });
		expect(n).toBe(4);
		expect(f.counts().validations).toBe(4);
		expect(f.clock.timers.size).toBe(0);
	});
	test("probe finishes before any polling delay and probes never overlap", async () => {
		const gate = deferred<{ status: "unmet" }>();
		let n = 0;
		const f = fixture({
			probe: async () => {
				n++;
				return gate.promise;
			},
		});
		const controller = new AbortController();
		const work = f.waiter.run({ ...request(), signal: controller.signal });
		await flush();
		expect(f.clock.timers.size).toBe(1);
		await f.clock.advance(60);
		expect(n).toBe(1);
		gate.resolve({ status: "unmet" });
		await flush();
		expect(f.clock.timers.size).toBe(2);
		controller.abort();
		expect(await work).toEqual({ status: "unavailable", reason: "cancelled" });
		expect(f.clock.timers.size).toBe(0);
	});
	test("preabort calls neither verifier nor probe", async () => {
		const f = fixture();
		const controller = new AbortController();
		controller.abort();
		expect(await f.waiter.run({ ...request(), signal: controller.signal })).toEqual({
			status: "unavailable",
			reason: "cancelled",
		});
		expect(f.counts()).toEqual({ validations: 0, probes: 0 });
	});
	test("hung initial verification retains separate capacity after cancellation", async () => {
		const gate = deferred<any>();
		let calls = 0;
		const f = fixture({
			limits: { verification: 1 },
			verifier: {
				verify: async () => {
					calls++;
					return gate.promise;
				},
			},
		});
		const c = new AbortController();
		const work = f.waiter.run({ ...request(), signal: c.signal });
		await flush();
		c.abort();
		expect(await work).toEqual({ status: "unavailable", reason: "cancelled" });
		for (let i = 0; i < 8; i++)
			expect(await f.waiter.run(request())).toEqual({
				status: "unavailable",
				reason: "waiter_capacity_exceeded",
			});
		expect(calls).toBe(1);
		gate.reject(new Error("private"));
		await flush();
		expect(f.clock.timers.size).toBe(0);
	});
	test("zero-wait computation uses one bounded operation budget", async () => {
		const f = fixture({
			operationTimeoutMs: 10,
			verifier: { verify: () => new Promise(() => {}) },
		});
		const work = f.waiter.run(request(context, 0));
		await flush();
		await f.clock.advance(10);
		expect(await work).toEqual({ status: "unavailable", reason: "deadline_exceeded" });
		expect(f.clock.timers.size).toBe(0);
	});
	for (const end of ["resolve", "reject"] as const)
		test(`hung cancelled probe retains all quotas until late ${end}`, async () => {
			const gate = deferred<any>();
			let n = 0;
			const f = fixture({
				limits: { total: 1, tenant: 1, principal: 1 },
				probe: async () => {
					n++;
					return n === 1 ? gate.promise : { status: "met" };
				},
			});
			const c = new AbortController();
			const work = f.waiter.run({ ...request(), signal: c.signal });
			await flush();
			c.abort();
			expect(await work).toEqual({ status: "unavailable", reason: "cancelled" });
			for (let i = 0; i < 8; i++)
				expect(await f.waiter.run(request())).toEqual({
					status: "unavailable",
					reason: "waiter_capacity_exceeded",
				});
			expect(n).toBe(1);
			if (end === "resolve") gate.resolve({ status: "met" });
			else gate.reject(new Error("secret"));
			await flush();
			expect(f.counts().validations).toBe(9);
			expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
			expect(n).toBe(2);
			expect(f.clock.timers.size).toBe(0);
		});
	test("deadline does not release hanging probe capacity or retry it", async () => {
		let calls = 0;
		const f = fixture({
			limits: { total: 1 },
			probe: () => {
				calls++;
				return new Promise(() => {});
			},
		});
		const work = f.waiter.run(request(context, 25));
		await flush();
		await f.clock.advance(25);
		expect(await work).toEqual({ status: "unavailable", reason: "deadline_exceeded" });
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		expect(calls).toBe(1);
	});
	test("principal and tenant quotas isolate scopes; other tenant still progresses", async () => {
		const gates: ReturnType<typeof deferred<any>>[] = [];
		const f = fixture({
			limits: { principal: 1, tenant: 2, total: 3 },
			probe: async () => {
				const gate = deferred<any>();
				gates.push(gate);
				return gate.promise;
			},
		});
		const bob = { ...context, principal: { type: "user", id: "bob" } };
		const carol = { ...context, principal: { type: "user", id: "carol" } };
		const other = { ...context, authority: { ...context.authority, tenant: "other" } };
		const one = f.waiter.run(request());
		await flush();
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		const two = f.waiter.run(request(bob));
		await flush();
		expect(await f.waiter.run(request(carol))).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		const three = f.waiter.run(request(other));
		await flush();
		expect(gates.length).toBe(3);
		gates.forEach((g) => g.resolve({ status: "met" }));
		expect(await Promise.all([one, two, three])).toEqual([
			{ status: "admitted" },
			{ status: "admitted" },
			{ status: "admitted" },
		]);
	});
	test("reentrant probe cannot bypass reservation", async () => {
		let inner: unknown;
		let waiter: ReturnType<typeof createCheckpointWaiter>;
		const f = fixture({
			limits: { total: 1 },
			probe: async () => {
				inner = await waiter.run(request());
				return { status: "met" };
			},
		});
		waiter = f.waiter;
		expect(await waiter.run(request())).toEqual({ status: "admitted" });
		expect(inner).toEqual({ status: "unavailable", reason: "waiter_capacity_exceeded" });
	});
	test("revocation during successful probe rejects post-met validation", async () => {
		let n = 0;
		const f = fixture({
			verifier: {
				verify: async () =>
					++n === 1
						? { status: "ok", value: payload() }
						: { status: "unavailable", reason: "revoked_checkpoint" },
			},
		});
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "invalid_checkpoint",
		});
		expect(f.counts().probes).toBe(1);
	});
	test("expiry on polling wake ends without another probe", async () => {
		let n = 0,
			p = 0;
		const f = fixture({
			verifier: {
				verify: async () =>
					++n === 1
						? { status: "ok", value: payload() }
						: { status: "unavailable", reason: "expired_checkpoint" },
			},
			probe: async () => {
				p++;
				return { status: "unmet" };
			},
		});
		const work = f.waiter.run(request());
		await flush();
		await f.clock.advance(50);
		expect(await work).toEqual({ status: "unavailable", reason: "expired_checkpoint" });
		expect(p).toBe(1);
	});
	test("post-met verification shares original deadline and cannot admit late", async () => {
		const late = deferred<any>();
		let n = 0;
		const f = fixture({
			verifier: {
				verify: async () => (++n === 1 ? { status: "ok", value: payload() } : late.promise),
			},
		});
		const work = f.waiter.run(request(context, 25));
		await flush();
		await f.clock.advance(25);
		expect(await work).toEqual({ status: "unavailable", reason: "deadline_exceeded" });
		late.resolve({ status: "ok", value: payload() });
		await flush();
		expect(f.clock.timers.size).toBe(0);
	});
	test("request captures once and does not invoke getters", async () => {
		const f = fixture();
		let reads = 0;
		const bad = {
			...request(),
			get checkpoint() {
				reads++;
				return "test-token";
			},
		};
		expect(await f.waiter.run(bad)).toEqual({
			status: "unavailable",
			reason: "invalid_checkpoint",
		});
		expect(reads).toBe(0);
		expect(f.counts().validations).toBe(0);
	});
	test("mutation while verification is pending cannot change captured context/token", async () => {
		const gate = deferred<any>();
		let captured: any;
		let n = 0;
		const f = fixture({
			verifier: {
				verify: async (input) => {
					captured = input;
					return ++n === 1 ? gate.promise : { status: "ok", value: payload(input.expected) };
				},
			},
		});
		const ctx = { ...structuredClone(context), principal: { ...context.principal } };
		const req = request(ctx);
		const work = f.waiter.run(req);
		await flush();
		req.checkpoint = "changed";
		ctx.principal.id = "mallory";
		expect(captured.token).toBe("test-token");
		expect(captured.expected.principal.id).toBe("alice");
		gate.resolve({ status: "ok", value: payload() });
		expect(await work).toEqual({ status: "admitted" });
	});
	for (const value of [
		{ status: "met", extra: true },
		{ status: "unavailable", reason: "allow" },
		{ status: "allowed" },
		null,
	])
		test(`malformed probe result fails closed ${JSON.stringify(value)}`, async () => {
			const f = fixture({ probe: async () => value as any });
			expect(await f.waiter.run(request())).toEqual({
				status: "unavailable",
				reason: "dependency_unavailable",
			});
			expect(f.clock.timers.size).toBe(0);
		});
	test("throwing/rejected probe sanitizes errors and releases capacity", async () => {
		let n = 0;
		const f = fixture({
			limits: { total: 1 },
			probe: async () => {
				if (++n === 1) throw new Error("SECRET");
				return { status: "met" };
			},
		});
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "dependency_unavailable",
		});
		expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
	});
	test("forged verifier payload and mismatched context cannot reach probe", async () => {
		for (const value of [{}, payload({ ...context, principal: { type: "user", id: "mallory" } })]) {
			const f = fixture({
				verifier: { verify: async () => ({ status: "ok", value: value as any }) },
			});
			expect((await f.waiter.run(request())).status).toBe("unavailable");
			expect(f.counts().probes).toBe(0);
		}
	});
	test("backward monotonic clock fails closed", async () => {
		const clock = new Clock();
		clock.time = 10;
		const f = fixture({
			clock,
			probe: async () => {
				clock.time = 0;
				return { status: "met" };
			},
		});
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "dependency_unavailable",
		});
		expect(clock.timers.size).toBe(0);
	});
	test("limits and schedule bounds cannot be enlarged", () => {
		for (const extra of [
			{ limits: { total: 257 } },
			{ limits: { tenant: 17 } },
			{ limits: { principal: 5 } },
			{ limits: { verification: 33 } },
			{ pollMs: 24 },
			{ pollMs: 251 },
			{ operationTimeoutMs: 0 },
			{ operationTimeoutMs: 1001 },
		])
			expect(() => fixture(extra)).toThrow();
	});
	test("bad request bounds and unknown fields do not allocate or validate", async () => {
		const f = fixture();
		for (const input of [
			{ ...request(), waitMs: -1 },
			{ ...request(), waitMs: 5001 },
			{ ...request(), waitMs: 0.1 },
			{ ...request(), extra: true },
			{ ...request(), checkpoint: "x".repeat(8193) },
		])
			expect(await f.waiter.run(input)).toEqual({
				status: "unavailable",
				reason: "invalid_checkpoint",
			});
		expect(f.counts()).toEqual({ validations: 0, probes: 0 });
	});
});

describe("checkpoint waiter lifecycle and quota boundaries", () => {
	test("default principal ceiling is four and retained after abandonment", async () => {
		const f = fixture({ probe: () => new Promise(() => {}) });
		const controllers = Array.from({ length: 4 }, () => new AbortController());
		const work = controllers.map((c) => f.waiter.run({ ...request(), signal: c.signal }));
		await flush();
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		controllers.forEach((c) => c.abort());
		await Promise.all(work);
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		expect(f.clock.timers.size).toBe(0);
	});
	test("default tenant ceiling is sixteen and total ceiling is256", async () => {
		for (const tenantBound of [true, false]) {
			const f = fixture({ probe: () => new Promise(() => {}) });
			const count = tenantBound ? 16 : 256;
			const work: Promise<unknown>[] = [];
			for (let i = 0; i < count; i++) {
				const ctx = {
					...context,
					authority: { ...context.authority, tenant: tenantBound ? "tenant" : `tenant-${i}` },
					principal: { type: "user", id: `p-${i}` },
				};
				work.push(f.waiter.run(request(ctx, 5000)));
				await flush();
			}
			const next = {
				...context,
				authority: { ...context.authority, tenant: tenantBound ? "tenant" : "new" },
				principal: { type: "user", id: "new" },
			};
			expect(await f.waiter.run(request(next))).toEqual({
				status: "unavailable",
				reason: "waiter_capacity_exceeded",
			});
			await f.clock.advance(5000);
			await Promise.all(work);
			expect(f.clock.timers.size).toBe(0);
		}
	});
	test("default verification ceiling32 counts abandoned initial verification", async () => {
		let calls = 0;
		const f = fixture({
			verifier: {
				verify: () => {
					calls++;
					return new Promise(() => {});
				},
			},
		});
		const work = Array.from({ length: 32 }, () => f.waiter.run(request()));
		await flush();
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		await f.clock.advance(100);
		await Promise.all(work);
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		expect(calls).toBe(32);
	});
	test("epoch or operation changes cannot reset principal capacity", async () => {
		const f = fixture({ limits: { principal: 1 }, probe: () => new Promise(() => {}) });
		const work = f.waiter.run(request());
		await flush();
		for (const ctx of [
			{ ...context, authority: { ...context.authority, restoreEpoch: "new" } },
			{
				...context,
				operationScope: {
					kind: "resource" as const,
					resourceType: "document",
					resourceId: "another",
					incarnation: "second",
				},
			},
		])
			expect(await f.waiter.run(request(ctx))).toEqual({
				status: "unavailable",
				reason: "waiter_capacity_exceeded",
			});
		await f.clock.advance(100);
		await work;
	});
	test("tuple scope keys cannot collide through delimiter-containing IDs", async () => {
		const gates: ReturnType<typeof deferred<any>>[] = [];
		const f = fixture({
			limits: { tenant: 1 },
			probe: async () => {
				const gate = deferred<any>();
				gates.push(gate);
				return gate.promise;
			},
		});
		const first = {
			...context,
			authority: { ...context.authority, application: "app|prod", environment: "env" },
		};
		const second = {
			...context,
			authority: { ...context.authority, application: "app", environment: "prod|env" },
		};
		const one = f.waiter.run(request(first)),
			two = f.waiter.run(request(second));
		await flush();
		expect(gates.length).toBe(2);
		gates.forEach((g) => g.resolve({ status: "met" }));
		expect(await Promise.all([one, two])).toEqual([{ status: "admitted" }, { status: "admitted" }]);
	});
	test("abort listener removed on success, refusal, exception, deadline and cancellation", async () => {
		const originalAdd = EventTarget.prototype.addEventListener,
			originalRemove = EventTarget.prototype.removeEventListener;
		const tracked = new Set<EventTarget>();
		let adds = 0,
			removes = 0;
		EventTarget.prototype.addEventListener = function (...args: Parameters<typeof originalAdd>) {
			if (tracked.has(this) && args[0] === "abort") adds++;
			return originalAdd.apply(this, args);
		};
		EventTarget.prototype.removeEventListener = function (
			...args: Parameters<typeof originalRemove>
		) {
			if (tracked.has(this) && args[0] === "abort") removes++;
			return originalRemove.apply(this, args);
		};
		try {
			for (const mode of ["success", "refusal", "exception", "deadline", "cancel"]) {
				const c = new AbortController();
				tracked.add(c.signal);
				const f = fixture({
					probe: async () => {
						if (mode === "exception") throw new Error("private");
						if (mode === "deadline" || mode === "cancel") return new Promise(() => {});
						return { status: mode === "refusal" ? "unmet" : "met" };
					},
				});
				const work = f.waiter.run({ ...request(context, 0), signal: c.signal });
				await flush();
				if (mode === "deadline") await f.clock.advance(1000);
				if (mode === "cancel") c.abort();
				await work;
				expect(adds).toBe(removes);
				expect(f.clock.timers.size).toBe(0);
			}
		} finally {
			EventTarget.prototype.addEventListener = originalAdd;
			EventTarget.prototype.removeEventListener = originalRemove;
		}
	});
	test("cancel while sleeping prevents any further verifier or probe", async () => {
		let probes = 0;
		const f = fixture({
			probe: async () => {
				probes++;
				return { status: "unmet" };
			},
		});
		const c = new AbortController();
		const work = f.waiter.run({ ...request(), signal: c.signal });
		await flush();
		expect(f.clock.timers.size).toBe(2);
		c.abort();
		expect(await work).toEqual({ status: "unavailable", reason: "cancelled" });
		await f.clock.advance(100);
		expect(f.counts().validations).toBe(1);
		expect(probes).toBe(1);
		expect(f.clock.timers.size).toBe(0);
	});
	test("synchronous verifier reentrancy counts in-flight reservation", async () => {
		let waiter: ReturnType<typeof createCheckpointWaiter>;
		let inner: unknown;
		const f = fixture({
			limits: { verification: 1 },
			verifier: {
				verify: async () => {
					inner = await waiter.run(request());
					return { status: "ok", value: payload() };
				},
			},
		});
		waiter = f.waiter;
		expect(await waiter.run(request())).toEqual({ status: "admitted" });
		expect(inner).toEqual({ status: "unavailable", reason: "waiter_capacity_exceeded" });
	});
	test("malformed verifier results and accessor probe outcomes never become admission", async () => {
		let reads = 0;
		const values = [
			{ status: "ok", value: payload(), extra: 1 },
			{ status: "unavailable", reason: "unknown" },
			{ status: "allow" },
			null,
		];
		for (const value of values) {
			const f = fixture({ verifier: { verify: async () => value as any } });
			expect(await f.waiter.run(request())).toEqual({
				status: "unavailable",
				reason: "dependency_unavailable",
			});
			expect(f.counts().probes).toBe(0);
		}
		const f = fixture({
			probe: async () => ({
				get status() {
					reads++;
					return "met" as const;
				},
			}),
		});
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "dependency_unavailable",
		});
		expect(reads).toBe(0);
	});
	test("late verification resolution after abort cannot allocate admission or probe", async () => {
		const gate = deferred<any>();
		let calls = 0;
		const f = fixture({
			limits: { verification: 1, total: 1 },
			verifier: {
				verify: async () => (++calls === 1 ? gate.promise : { status: "ok", value: payload() }),
			},
		});
		const c = new AbortController();
		const work = f.waiter.run({ ...request(), signal: c.signal });
		await flush();
		c.abort();
		expect(await work).toEqual({ status: "unavailable", reason: "cancelled" });
		gate.resolve({ status: "ok", value: payload() });
		await flush();
		expect(f.counts().probes).toBe(0);
		expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
	});
	test("clock failure before validation is unavailable, never an unbounded wait", async () => {
		const clock = new Clock();
		clock.now = () => Number.NaN;
		const f = fixture({ clock });
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "dependency_unavailable",
		});
		expect(f.counts()).toEqual({ validations: 0, probes: 0 });
	});
});

test("timer cleanup failure fails closed but cannot strand admission capacity", async () => {
	const clock = new Clock();
	let fail = true;
	const original = clock.clearTimeout;
	clock.clearTimeout = (id) => {
		original(id);
		if (fail) {
			fail = false;
			throw new Error("private");
		}
	};
	const f = fixture({ clock, limits: { total: 1 } });
	expect(await f.waiter.run(request())).toEqual({
		status: "unavailable",
		reason: "dependency_unavailable",
	});
	expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
	expect(clock.timers.size).toBe(0);
});
