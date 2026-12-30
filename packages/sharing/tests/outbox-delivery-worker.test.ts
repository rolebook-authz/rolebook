import { describe, expect, test, spyOn } from "bun:test";
import {
	createOutboxDeliveryWorker,
	type OutboxDeliveryClaim,
	type OutboxDeliveryDecision,
	type OutboxDeliveryPort,
	type OutboxDeliverySink,
} from "../src/outbox-delivery-worker.js";
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
const claim = (id = "event"): OutboxDeliveryClaim =>
	Object.freeze({
		eventId: id,
		kind: "audit",
		payload: Object.freeze({ secret: "payload" }),
		deliveryToken: Object.freeze({ environmentId: "env", eventId: id, generation: "1" }),
	});
function fixture(
	deliver: OutboxDeliverySink = async () => ({ status: "delivered" }),
	claims: readonly OutboxDeliveryClaim[] = [claim()],
) {
	const calls: string[] = [];
	const port: OutboxDeliveryPort = {
		async claim(input) {
			calls.push(`claim:${input.limit}:${input.leaseMs}`);
			return claims;
		},
		async acknowledge() {
			calls.push("ack");
			return true;
		},
		async retry(_token, input) {
			calls.push(`retry:${input.delayMs}`);
			return true;
		},
		async quarantine(token, input) {
			calls.push(`quarantine:${input.reason}`);
			return { ...token, generation: "2" };
		},
	};
	const options = { outbox: port, deliver, batchSize: 2, leaseMs: 30000, deliveryTimeoutMs: 10000 };
	return { calls, port, options, make: () => createOutboxDeliveryWorker(options) };
}
describe("bounded outbox delivery worker", () => {
	test("captures options and methods, sends stable identities, returns frozen status only", async () => {
		const seen: unknown[] = [];
		const f = fixture(async (event, input) => {
			seen.push(event);
			expect(Object.isFrozen(event)).toBe(true);
			expect(input.signal.aborted).toBe(false);
			return { status: "delivered" };
		});
		const worker = f.make();
		f.options.batchSize = 32;
		f.options.deliver = async () => {
			throw Error("mutated");
		};
		f.port.acknowledge = async () => false;
		const result = await worker.runOnce();
		expect(f.calls).toEqual(["claim:2:30000", "ack"]);
		expect(seen).toEqual([
			{ environmentId: "env", eventId: "event", kind: "audit", payload: { secret: "payload" } },
		]);
		expect(result).toEqual({
			stopped: false,
			outcomes: [
				{ environmentId: "env", eventId: "event", generation: "1", status: "acknowledged" },
			],
		});
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.outcomes)).toBe(true);
		expect(Object.isFrozen(result.outcomes[0])).toBe(true);
	});
	test("explicit retry/quarantine/unresolved classification", async () => {
		for (const selected of [
			{ status: "retry", delayMs: 0 },
			{ status: "retry", delayMs: 300000 },
			{ status: "quarantine", reason: "operator-selected" },
			{ status: "unresolved" },
		] as const) {
			const f = fixture(async () => selected);
			const result = await f.make().runOnce();
			expect(result.outcomes[0]?.status).toBe(
				selected.status === "retry"
					? "retried"
					: selected.status === "quarantine"
						? "quarantined"
						: "unresolved",
			);
			expect(f.calls).toHaveLength(selected.status === "unresolved" ? 1 : 2);
		}
	});
	test("stale eligibility never becomes success and settlement errors stay unknown without leakage", async () => {
		for (const selected of [
			{ status: "delivered" },
			{ status: "retry", delayMs: 1 },
			{ status: "quarantine", reason: "terminal" },
		] as const) {
			const f = fixture(async () => selected);
			f.port.acknowledge = async () => false;
			f.port.retry = async () => false;
			f.port.quarantine = async () => undefined;
			expect((await f.make().runOnce()).outcomes[0]?.status).toBe("stale");
		}
		const f = fixture();
		f.port.acknowledge = async () => {
			throw { secret: "credentials" };
		};
		const result = await f.make().runOnce();
		expect(result.outcomes[0]).toMatchObject({ status: "unresolved", reason: "settlement-error" });
		expect(JSON.stringify(result)).not.toContain("credentials");
		expect(f.calls).toHaveLength(1);
	});
	test("callback throw and malformed/accessor/proxy decisions never settle or leak", async () => {
		const f = fixture(async () => {
			throw { secret: "sink-secret" };
		});
		const result = await f.make().runOnce();
		expect(result.outcomes[0]).toMatchObject({ status: "unresolved", reason: "sink-error" });
		expect(JSON.stringify(result)).not.toContain("sink-secret");
		expect(f.calls).toHaveLength(1);
		const values: unknown[] = [
			undefined,
			null,
			false,
			"delivered",
			{ status: "delivered", extra: true },
			{ status: "unknown" },
			{ status: "retry", delayMs: -1 },
			{ status: "retry", delayMs: 0.5 },
			{ status: "retry", delayMs: 300001 },
			{ status: "quarantine", reason: " " },
			{ status: "quarantine", reason: "x\0" },
			{ status: "quarantine", reason: "x".repeat(1025) },
			Object.create({ status: "delivered" }),
			Object.defineProperty({}, "status", {
				get() {
					throw Error("getter");
				},
				enumerable: true,
			}),
			Object.defineProperty({ status: "delivered" }, "hidden", { value: 1 }),
			{ status: "delivered", [Symbol("secret")]: true },
			new Proxy(
				{},
				{
					getPrototypeOf() {
						throw Error("proxy");
					},
				},
			),
		];
		for (const value of values) {
			const f = fixture(async () => value as OutboxDeliveryDecision);
			expect((await f.make().runOnce()).outcomes[0]).toMatchObject({
				status: "unresolved",
				reason: "invalid-result",
			});
			expect(f.calls).toHaveLength(1);
		}
	});
	test("finite integer bounds reject construction before claims", () => {
		const f = fixture();
		for (const batchSize of [0, 33, 1.1, Number.NaN, Infinity])
			expect(() => createOutboxDeliveryWorker({ ...f.options, batchSize })).toThrow();
		for (const leaseMs of [0, 300001, 1.2, Number.NaN])
			expect(() => createOutboxDeliveryWorker({ ...f.options, leaseMs })).toThrow();
		for (const deliveryTimeoutMs of [0, 30001, 1.5, Infinity])
			expect(() => createOutboxDeliveryWorker({ ...f.options, deliveryTimeoutMs })).toThrow();
		expect(() => createOutboxDeliveryWorker({ ...f.options, deliver: null as never })).toThrow();
		expect(f.calls).toEqual([]);
	});
	test("one bounded claim admits at most batchSize concurrent sinks, rejecting overlapping runs", async () => {
		const gates = [deferred<OutboxDeliveryDecision>(), deferred<OutboxDeliveryDecision>()];
		const started = deferred<undefined>();
		let count = 0;
		const f = fixture(async () => {
			const gate = gates[count++];
			if (count === 2) started.resolve(undefined);
			if (!gate) throw Error("too many");
			return gate.promise;
		}, [claim("one"), claim("two")]);
		const worker = f.make();
		const running = worker.runOnce();
		await started.promise;
		await expect(worker.runOnce()).rejects.toThrow("busy");
		expect(f.calls).toHaveLength(1);
		expect(count).toBe(2);
		for (const gate of gates) gate.resolve({ status: "delivered" });
		expect((await running).outcomes).toHaveLength(2);
		expect(f.calls).toEqual(["claim:2:30000", "ack", "ack"]);
	});
	test("pre-abort and abort during claim start no sinks; claim error is generic", async () => {
		const stop = new AbortController();
		stop.abort();
		const f = fixture(async () => {
			throw Error("must not start");
		});
		expect(await f.make().runOnce({ signal: stop.signal })).toEqual({
			stopped: true,
			outcomes: [],
		});
		expect(f.calls).toEqual([]);
		const gate = deferred<readonly OutboxDeliveryClaim[]>();
		f.port.claim = () => gate.promise;
		const stop2 = new AbortController();
		const worker = f.make();
		const running = worker.runOnce({ signal: stop2.signal });
		stop2.abort();
		gate.resolve([claim()]);
		expect((await running).outcomes[0]).toMatchObject({ status: "unresolved", reason: "aborted" });
		expect(f.calls).toEqual([]);
		f.port.claim = async () => {
			throw Error("private database details");
		};
		await expect(f.make().runOnce()).rejects.toThrow(
			"Outbox claim failed; reconcile possible committed leases",
		);
	});
	test("abort returns promptly but retains busy ownership until late sink rejection is observed", async () => {
		const gate = deferred<OutboxDeliveryDecision>();
		const started = deferred<undefined>();
		let received: AbortSignal | undefined;
		const f = fixture(async (_event, input) => {
			received = input.signal;
			started.resolve(undefined);
			return gate.promise;
		});
		const worker = f.make();
		const stop = new AbortController();
		const running = worker.runOnce({ signal: stop.signal });
		await started.promise;
		stop.abort();
		expect((await running).outcomes[0]).toMatchObject({ status: "unresolved", reason: "aborted" });
		expect(received?.aborted).toBe(true);
		await expect(worker.runOnce()).rejects.toThrow("busy");
		gate.reject(Error("late rejection"));
		await gate.promise.catch(() => {});
		await Promise.resolve(undefined);
		expect(f.calls).toHaveLength(1);
		const stopped = new AbortController();
		stopped.abort();
		expect((await worker.runOnce({ signal: stopped.signal })).outcomes).toEqual([]);
	});
	test("a synchronous overrun stops the batch before another sink starts or any result settles", async () => {
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			for (const selected of [
				{ status: "delivered" },
				{ status: "retry", delayMs: 1 },
				{ status: "quarantine", reason: "terminal" },
			] as const) {
				const signals: AbortSignal[] = [];
				const f = fixture(
					async (_event, { signal }) => {
						signals.push(signal);
						now += 10_001;
						return selected;
					},
					[claim("one"), claim("two")],
				);
				const result = await f.make().runOnce();
				expect(result.stopped).toBe(true);
				expect(signals).toHaveLength(1);
				expect(signals[0]?.aborted).toBe(true);
				expect(signals[0]?.reason.message).toBe("Outbox sink deadline exceeded");
				expect(result.outcomes).toHaveLength(2);
				for (const outcome of result.outcomes)
					expect(outcome).toMatchObject({ status: "unresolved", reason: "timeout" });
				expect(f.calls).toEqual(["claim:2:30000"]);
			}
		} finally {
			clock.mockRestore();
		}
	});
	test("synchronous work across sinks exhausts the batch deadline before the third sink", async () => {
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const first = deferred<OutboxDeliveryDecision>();
		try {
			const seen: string[] = [];
			const f = fixture(
				async ({ eventId }) => {
					seen.push(eventId);
					now += 6_000;
					if (eventId === "one") return first.promise;
					return { status: "delivered" };
				},
				[claim("one"), claim("two"), claim("three")],
			);
			f.options.batchSize = 3;
			const result = await f.make().runOnce();
			expect(seen).toEqual(["one", "two"]);
			expect(f.calls).toEqual(["claim:3:30000"]);
			expect(result.stopped).toBe(true);
			expect(result.outcomes).toHaveLength(3);
			for (const outcome of result.outcomes)
				expect(outcome).toMatchObject({ status: "unresolved", reason: "timeout" });
		} finally {
			first.resolve({ status: "delivered" });
			clock.mockRestore();
		}
	});
	test("a failed initial clock read stops delivery before starting the sink", async () => {
		const clock = spyOn(performance, "now").mockReturnValue(Number.NaN);
		try {
			let calls = 0;
			const f = fixture(async () => {
				calls++;
				return { status: "delivered" };
			});
			const result = await f.make().runOnce();
			expect(calls).toBe(0);
			expect(f.calls).toEqual(["claim:2:30000"]);
			expect(result.stopped).toBe(true);
			expect(result.outcomes[0]).toMatchObject({ status: "unresolved", reason: "timeout" });
		} finally {
			clock.mockRestore();
		}
	});
	test("a late microtask or a failed clock stops delivery before result validation", async () => {
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			for (const end of [10_001, Number.NaN]) {
				now = 0;
				const f = fixture(async () => {
					await Promise.resolve();
					now = end;
					return { status: "delivered" };
				});
				const result = await f.make().runOnce();
				expect(result.stopped).toBe(true);
				expect(result.outcomes[0]).toMatchObject({ status: "unresolved", reason: "timeout" });
				expect(f.calls).toEqual(["claim:2:30000"]);
			}
		} finally {
			clock.mockRestore();
		}
	});
	test("timeout abandons late fulfillment, retains busy state and clears callback timers", async () => {
		const gate = deferred<OutboxDeliveryDecision>();
		const f = fixture(async () => gate.promise);
		f.options.deliveryTimeoutMs = 1;
		const clear = spyOn(globalThis, "clearTimeout");
		try {
			const worker = f.make();
			const result = await worker.runOnce();
			expect(result.outcomes[0]).toMatchObject({ status: "unresolved", reason: "timeout" });
			expect(result.stopped).toBe(true);
			await expect(worker.runOnce()).rejects.toThrow("busy");
			gate.resolve({ status: "delivered" });
			await gate.promise;
			await Promise.resolve(undefined);
			expect(f.calls).toHaveLength(1);
			expect(clear).toHaveBeenCalled();
		} finally {
			clear.mockRestore();
		}
	});
	test("abort inside first sink prevents not-yet-started sibling; submitted settlement remains honestly observed", async () => {
		const stop = new AbortController();
		let calls = 0;
		const f = fixture(async () => {
			calls++;
			stop.abort();
			return { status: "delivered" };
		}, [claim("one"), claim("two")]);
		expect(
			(await f.make().runOnce({ signal: stop.signal })).outcomes.every(
				(row) => row.status === "unresolved",
			),
		).toBe(true);
		expect(calls).toBe(1);
		expect(f.calls).toHaveLength(1);
		const ack = deferred<boolean>();
		const submitted = deferred<undefined>();
		const g = fixture();
		g.port.acknowledge = () => {
			submitted.resolve(undefined);
			return ack.promise;
		};
		const abort = new AbortController();
		const worker = g.make();
		const running = worker.runOnce({ signal: abort.signal });
		await submitted.promise;
		abort.abort();
		await expect(worker.runOnce()).rejects.toThrow("busy");
		ack.resolve(true);
		expect(await running).toMatchObject({ stopped: true, outcomes: [{ status: "acknowledged" }] });
	});

	test("invalid signal capture or registration never strands ownership", async () => {
		const f = fixture();
		const worker = f.make();
		await expect(
			worker.runOnce({
				get signal(): AbortSignal {
					throw Error("capture failed");
				},
			}),
		).rejects.toThrow("capture failed");
		await expect(worker.runOnce({ signal: {} as AbortSignal })).rejects.toThrow("AbortSignal");
		const controller = new AbortController();
		const add = spyOn(controller.signal, "addEventListener").mockImplementation(() => {
			throw Error("registration failed");
		});
		const remove = spyOn(controller.signal, "removeEventListener").mockImplementation(() => {
			throw Error("cleanup failed");
		});
		try {
			await expect(worker.runOnce({ signal: controller.signal })).rejects.toThrow(
				"registration failed",
			);
			expect(f.calls).toEqual([]);
		} finally {
			add.mockRestore();
			remove.mockRestore();
		}
		expect((await worker.runOnce()).outcomes[0]?.status).toBe("acknowledged");
	});
	test("maximum batch uses one shared cancellation listener and cleans timers on success", async () => {
		const gates = Array.from({ length: 32 }, () => deferred<OutboxDeliveryDecision>());
		const started = deferred<undefined>();
		let count = 0;
		const f = fixture(
			async () => {
				const gate = gates[count++];
				if (count === 32) started.resolve(undefined);
				if (!gate) throw Error("extra callback");
				return gate.promise;
			},
			Array.from({ length: 32 }, (_, i) => claim(String(i))),
		);
		f.options.batchSize = 32;
		const add = spyOn(AbortSignal.prototype, "addEventListener");
		const clear = spyOn(globalThis, "clearTimeout");
		try {
			const run = f.make().runOnce();
			await started.promise;
			expect(add.mock.calls.filter((call) => call[0] === "abort")).toHaveLength(1);
			for (const gate of gates) gate.resolve({ status: "delivered" });
			expect((await run).outcomes).toHaveLength(32);
			expect(clear.mock.calls).toHaveLength(32);
		} finally {
			add.mockRestore();
			clear.mockRestore();
		}
	});

	test("settlements are serialized and queued settlement rechecks abort", async () => {
		const firstAck = deferred<boolean>(),
			submitted = deferred<undefined>();
		let acks = 0;
		const f = fixture(undefined, [claim("one"), claim("two")]);
		f.port.acknowledge = () => {
			acks++;
			submitted.resolve(undefined);
			return firstAck.promise;
		};
		const stop = new AbortController();
		const worker = f.make();
		const run = worker.runOnce({ signal: stop.signal });
		await submitted.promise;
		await Promise.resolve(undefined);
		expect(acks).toBe(1);
		stop.abort();
		firstAck.resolve(true);
		const result = await run;
		expect(result.outcomes.map((x) => x.status)).toEqual(["acknowledged", "unresolved"]);
		expect(acks).toBe(1);
	});

	test("queued retry/quarantine/ACK stop after abort and a rejected head releases the next run", async () => {
		for (const selected of [
			{ status: "delivered" },
			{ status: "retry", delayMs: 0 },
			{ status: "quarantine", reason: "terminal" },
		] as const) {
			const head = deferred<boolean>(),
				submitted = deferred<undefined>();
			let ackCalls = 0,
				retryCalls = 0,
				quarantineCalls = 0;
			const f = fixture(
				async (event) => (event.eventId === "one" ? { status: "delivered" } : selected),
				[claim("one"), claim("two")],
			);
			f.port.acknowledge = () => {
				ackCalls++;
				if (ackCalls === 1) {
					submitted.resolve(undefined);
					return head.promise;
				}
				return Promise.resolve(true);
			};
			f.port.retry = async () => {
				retryCalls++;
				return true;
			};
			f.port.quarantine = async (token) => {
				quarantineCalls++;
				return token;
			};
			const worker = f.make(),
				abort = new AbortController();
			const run = worker.runOnce({ signal: abort.signal });
			await submitted.promise;
			abort.abort();
			head.reject(Error("unknown first settlement"));
			const result = await run;
			expect(result.outcomes[0]).toMatchObject({
				status: "unresolved",
				reason: "settlement-error",
			});
			expect(result.outcomes[1]).toMatchObject({ status: "unresolved", reason: "aborted" });
			expect(ackCalls).toBe(1);
			expect(retryCalls + quarantineCalls).toBe(0);
			expect((await worker.runOnce()).outcomes.every((row) => row.status !== "unresolved")).toBe(
				true,
			);
		}
	});
	test("never-settling sink cannot admit replacement work after timeout", async () => {
		const f = fixture(() => new Promise<OutboxDeliveryDecision>(() => {}));
		f.options.deliveryTimeoutMs = 1;
		const worker = f.make();
		expect((await worker.runOnce()).stopped).toBe(true);
		await expect(worker.runOnce()).rejects.toThrow("busy");
		expect(f.calls).toHaveLength(1);
	});

	test("empty claim returns without sink and oversized storage result refuses all deliveries", async () => {
		const f = fixture(async () => {
			throw Error("no sink");
		}, []);
		expect(await f.make().runOnce()).toEqual({ stopped: false, outcomes: [] });
		const g = fixture(undefined, [claim("one"), claim("two"), claim("three")]);
		await expect(g.make().runOnce()).rejects.toThrow("batch bound");
		expect(g.calls).toHaveLength(1);
	});
});
