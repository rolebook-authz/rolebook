import { describe, expect, spyOn, test } from "bun:test";
import type { CheckpointContext, CheckpointPayload } from "../src/checkpoint-contract.js";
import {
	type CheckpointWaitObservation,
	type CheckpointWaiterClock,
	type CheckpointWaiterDiagnosticsOptions,
	type CheckpointWaiterOptions,
	createCheckpointWaiter,
} from "../src/checkpoint-waiter.js";
import { observeSettlement } from "../src/operational-diagnostics.js";
import { createSharingDiagnosticsRecorder } from "../src/sharing-diagnostics.js";
import { tenantSharingFrom } from "../src/sharing.js";

const SECRET = "SECRETtenantzz";
const context: CheckpointContext = {
	issuer: "issuer-SECRET",
	audience: "service",
	authority: {
		application: "app",
		environment: "prod",
		tenant: SECRET,
		authoritySet: "primary",
		restoreEpoch: "epoch",
	},
	principal: { type: "user", id: "SECRET-principal" },
	operationScope: {
		kind: "resource",
		resourceType: "document",
		resourceId: "SECRET-doc",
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
const request = (waitMs = 100, ctx = context) => ({
	checkpoint: "SECRET-checkpoint-token",
	context: ctx,
	waitMs,
});
const flush = async () => {
	for (let i = 0; i < 30; i++) await Promise.resolve();
};
const turns = async (count = 4) => {
	for (let i = 0; i < count; i++) await new Promise((resolve) => setTimeout(resolve, 1));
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
	reads = 0;
	timers = new Map<number, { at: number; fn: () => void }>();
	now = () => {
		this.reads += 1;
		return this.time;
	};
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
function fixture(
	extra: Partial<CheckpointWaiterOptions> = {},
	diagnostics?: CheckpointWaiterDiagnosticsOptions | "omit",
) {
	const clock = new Clock();
	const seen: CheckpointWaitObservation[] = [];
	const waiter = createCheckpointWaiter({
		clock,
		verifier: { verify: async ({ expected }) => ({ status: "ok", value: payload(expected) }) },
		probe: async () => ({ status: "met" }),
		...extra,
		...(diagnostics === "omit"
			? {}
			: {
					diagnostics:
						diagnostics === undefined
							? {
									observe: (observation: CheckpointWaitObservation) => {
										seen.push(observation);
									},
								}
							: diagnostics,
				}),
	});
	return { clock, waiter, seen };
}

describe("checkpoint waiter diagnostics", () => {
	test("omitted: run is the original method, snapshot disabled with live capacity", async () => {
		const clock = new Clock();
		const waiter = createCheckpointWaiter({
			clock,
			verifier: { verify: async ({ expected }) => ({ status: "ok", value: payload(expected) }) },
			probe: async () => ({ status: "met" }),
		});
		expect(waiter.run.name).toBe("run");
		expect(await waiter.run(request())).toEqual({ status: "admitted" });
		const snapshot = waiter.diagnostics();
		expect(snapshot).toMatchObject({
			scope: "factory-local",
			enabled: false,
			capacity: { total: 0, verifying: 0 },
			totals: { admitted: 0, unknown: 0, rejected: 0 },
			observation: { status: "disabled", queueLimit: 0 },
		});
	});

	test("options are strictly captured; accessors are never invoked", () => {
		let invoked = 0;
		const accessor = Object.defineProperty({}, "observe", {
			enumerable: true,
			get() {
				invoked += 1;
				return () => {};
			},
		});
		for (const diagnostics of [null, { extra: 1 }, { queueLimit: 0 }, accessor, { observe: 1 }])
			expect(() => fixture({}, diagnostics as never)).toThrow(
				new TypeError("Invalid checkpoint waiter diagnostics options"),
			);
		expect(invoked).toBe(0);
		// Existing option errors keep their precedence over a bad diagnostics value.
		expect(() => fixture({ pollMs: 1 }, { queueLimit: 0 })).toThrow(
			new TypeError("Invalid checkpoint waiter options"),
		);
	});

	test("admitted, unmet, invalid and cancelled are recorded by fixed reason only", async () => {
		const f = fixture();
		expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
		const unmet = fixture({ probe: async () => ({ status: "unmet" }) });
		expect(await unmet.waiter.run(request(0))).toEqual({
			status: "unavailable",
			reason: "unmet_floor",
		});
		expect(await f.waiter.run({ ...request(), checkpoint: "" })).toEqual({
			status: "unavailable",
			reason: "invalid_checkpoint",
		});
		const controller = new AbortController();
		controller.abort();
		expect(await f.waiter.run({ ...request(), signal: controller.signal })).toEqual({
			status: "unavailable",
			reason: "cancelled",
		});
		await turns();
		const snapshot = f.waiter.diagnostics();
		expect(snapshot.totals.admitted).toBe(1);
		expect(snapshot.totals.unavailable).toMatchObject({ invalid_checkpoint: 1, cancelled: 1 });
		expect(unmet.waiter.diagnostics().totals.unavailable.unmet_floor).toBe(1);
		expect(f.seen.map((o) => [o.result, o.reason])).toEqual([
			["admitted", null],
			["unavailable", "invalid_checkpoint"],
			["unavailable", "cancelled"],
		]);
		const text = JSON.stringify([f.seen, snapshot, unmet.seen]);
		expect(text).not.toContain("SECRET");
		expect(text).not.toContain("9007199254740993");
		expect(Object.keys(snapshot.capacity).sort()).toEqual(["total", "verifying"]);
	});

	test("results match a waiter without diagnostics across deadline and capacity paths", async () => {
		const scenario = async (diagnostics?: CheckpointWaiterDiagnosticsOptions | "omit") => {
			const f = fixture(
				{ limits: { total: 1 }, probe: () => new Promise(() => {}) },
				diagnostics as never,
			);
			const work = f.waiter.run(request(25));
			await flush();
			await f.clock.advance(25);
			const first = await work;
			const second = await f.waiter.run(request());
			return { first, second, reads: f.clock.reads, capacity: f.waiter.diagnostics().capacity };
		};
		const without = await scenario("omit");
		for (const mode of [
			undefined,
			{ observe: () => Promise.reject(new Error("x")) },
			{
				observe: () => {
					throw new Error("y");
				},
			},
			{ observe: () => new Promise<void>(() => {}), observerTimeoutMs: 1 },
		])
			expect(await scenario(mode)).toEqual(without);
		expect(without.first).toEqual({ status: "unavailable", reason: "deadline_exceeded" });
		expect(without.second).toEqual({ status: "unavailable", reason: "waiter_capacity_exceeded" });
		// The hung probe still holds its reservation after its caller returned.
		expect(without.capacity).toEqual({ total: 1, verifying: 0 });
	});

	test("late verifier settlement: verifying stays counted until it settles, then frees", async () => {
		const gate = deferred<never>();
		const f = fixture({ limits: { verification: 1 }, verifier: { verify: () => gate.promise } });
		const controller = new AbortController();
		const work = f.waiter.run({ ...request(), signal: controller.signal });
		await flush();
		controller.abort();
		expect(await work).toEqual({ status: "unavailable", reason: "cancelled" });
		expect(f.waiter.diagnostics().capacity).toEqual({ total: 0, verifying: 1 });
		expect(await f.waiter.run(request())).toEqual({
			status: "unavailable",
			reason: "waiter_capacity_exceeded",
		});
		gate.reject(new Error("SECRET late"));
		await flush();
		expect(f.waiter.diagnostics().capacity).toEqual({ total: 0, verifying: 0 });
		await turns();
		expect(f.waiter.diagnostics().totals.unavailable).toMatchObject({
			cancelled: 1,
			waiter_capacity_exceeded: 1,
		});
		expect(JSON.stringify(f.seen)).not.toContain("SECRET");
	});

	test("late probe settlement releases the retained reservation only when it settles", async () => {
		const gate = deferred<{ status: "met" }>();
		let probes = 0;
		const f = fixture({
			limits: { total: 1, tenant: 1, principal: 1 },
			probe: async () => {
				probes += 1;
				return probes === 1 ? gate.promise : { status: "met" };
			},
		});
		const work = f.waiter.run(request(25));
		await flush();
		await f.clock.advance(25);
		expect(await work).toEqual({ status: "unavailable", reason: "deadline_exceeded" });
		expect(f.waiter.diagnostics().capacity.total).toBe(1);
		gate.resolve({ status: "met" });
		await flush();
		expect(f.waiter.diagnostics().capacity.total).toBe(0);
		expect(await f.waiter.run(request())).toEqual({ status: "admitted" });
		await turns();
		expect(f.waiter.diagnostics().totals).toMatchObject({ admitted: 1, rejected: 0 });
		expect(f.waiter.diagnostics().totals.unavailable.deadline_exceeded).toBe(1);
	});

	test("the diagnostic clock is separate from the waiter clock and never changes admission", async () => {
		const plain = fixture({}, "omit");
		await plain.waiter.run(request());
		const observed = fixture();
		const spy = spyOn(performance, "now").mockImplementation(() => Number.NaN);
		try {
			const faulty = fixture();
			expect(await faulty.waiter.run(request())).toEqual({ status: "admitted" });
			expect(faulty.clock.reads).toBe(plain.clock.reads);
			expect(faulty.waiter.diagnostics().timingUnavailable).toBe(1);
		} finally {
			spy.mockRestore();
		}
		await observed.waiter.run(request());
		expect(observed.clock.reads).toBe(plain.clock.reads);
		await turns();
		const [event] = observed.seen;
		expect(event?.timing).toBe("measured");
		expect(event?.durationMs).toBeGreaterThanOrEqual(0);
	});
});

describe("public boundary wrapper", () => {
	const operations = (authorize: () => Promise<never>) =>
		({
			authorize,
			execute: authorize,
			listAccessible: authorize,
			listAccess: authorize,
			describeAccess: authorize,
			permissions: authorize,
			auditHistory: authorize,
			explain: authorize,
		}) as never;

	test("without a recorder the caller gets the operation's own promise object", () => {
		const promise = new Promise<never>(() => {});
		const tenant = tenantSharingFrom(operations(() => promise));
		expect(tenant.authorize({} as never)).toBe(promise);
	});

	test("a synchronous throw stays synchronous and identical with a recorder", () => {
		const sentinel = new Error("sync");
		const recorder = createSharingDiagnosticsRecorder({});
		const tenant = tenantSharingFrom(
			operations(() => {
				throw sentinel;
			}),
			recorder,
		);
		let caught: unknown;
		try {
			void tenant.authorize({} as never);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBe(sentinel);
		expect(recorder?.snapshot().operations.authorize.rejected).toBe(1);
	});

	test("observeSettlement passes values through and never awaits a reporter", async () => {
		const reports: string[] = [];
		const value = { ok: true };
		expect(
			await observeSettlement(
				async () => value,
				(s) => reports.push(s),
			),
		).toBe(value);
		expect(
			observeSettlement(
				() => 7,
				(s) => reports.push(s),
			),
		).toBe(7);
		const sentinel = new Error("async");
		await expect(
			observeSettlement(
				() => Promise.reject(sentinel),
				() => {
					throw new Error("reporter fault is contained");
				},
			),
		).rejects.toBe(sentinel);
		expect(reports).toEqual(["returned", "returned"]);
	});
});
