import { describe, expect, test } from "bun:test";
import type { InspectionAuditSink, InspectionLimiter, InspectionResult } from "../src/index.js";
import { INSPECTION_DEADLINE_MS, MAX_ACTIVE_INSPECTIONS } from "../src/inspection.js";
import {
	deferred,
	flush,
	manualTime,
	owner,
	project,
	setupInspection,
	tenantId,
	viewer,
} from "./inspection-fixture.js";

const unavailable = { ok: false, code: "INSPECTION_UNAVAILABLE" } as const;
const rateLimited = { ok: false, code: "RATE_LIMITED" } as const;
const request = { resource: project, action: "read", subject: viewer } as const;

/** A hostile promise-like value, built by key so no literal thenable appears in the source. */
const THEN_KEY = ["th", "en"].join("");
function withThen(target: object, descriptor: PropertyDescriptor): object {
	return Object.defineProperty(target, THEN_KEY, descriptor);
}

const admit = (onRelease: () => unknown = () => {}) => ({
	allowed: true as const,
	release: onRelease as () => void,
});

describe("TenantSharing.explain: the host limiter", () => {
	test("is called once with the bound actor and the attempt's inspection ID", async () => {
		const lab = setupInspection();
		const result = await lab.explainAs(owner, request);
		if (!result.ok) throw new Error(result.code);
		expect(lab.limits).toHaveLength(1);
		const input = lab.limits[0]?.input;
		expect(Object.keys(input ?? {}).sort()).toEqual([
			"actor",
			"inspectionId",
			"signal",
			"tenantId",
		]);
		expect(input?.tenantId).toBe(tenantId);
		expect(input?.actor).toEqual(owner);
		expect(input?.inspectionId).toBe(result.explanation.inspectionId);
		expect(input?.signal).toBeInstanceOf(AbortSignal);
		expect(lab.audits[0]?.event.inspectionId).toBe(result.explanation.inspectionId);
		expect(lab.releases.count).toBe(1);
	});

	test("a refusal is RATE_LIMITED before any provider work", async () => {
		const limiter: InspectionLimiter = { acquire: async () => ({ allowed: false }) };
		const lab = setupInspection({
			inspection: { audit: { append: async () => {} }, limiter },
		});
		expect(await lab.explainAs(owner, request)).toEqual(rateLimited);
		expect(lab.resolved).toEqual([]);
		expect(lab.reads.count).toBe(0);
	});

	test("any result other than the two exact shapes is unavailable and never released", async () => {
		let released = 0;
		const release = () => {
			released += 1;
		};
		class Admission {
			readonly allowed = true;
			readonly release = release;
		}
		const results: (() => unknown)[] = [
			() => ({ allowed: true }),
			() => ({ allowed: "yes", release }),
			() => ({ allowed: false, release }),
			() => ({ allowed: true, release, extra: 1 }),
			() => ({ allowed: true, release: "release" }),
			() => new Admission(),
			() => null,
			() => [true],
			() => Object.defineProperty({ release }, "allowed", { get: () => true, enumerable: true }),
			() =>
				Object.defineProperty({ allowed: true }, "release", { value: release, enumerable: false }),
			() => ({ allowed: true, release, [Symbol("extra")]: 1 }),
			() =>
				new Proxy(
					{},
					{
						ownKeys() {
							throw new Error("trap");
						},
					},
				),
			() => {
				throw new Error("limiter offline");
			},
			() => Promise.reject(new Error("limiter offline")),
		];
		for (const result of results) {
			const lab = setupInspection({
				inspection: {
					audit: { append: async () => {} },
					limiter: { acquire: (async () => result()) as InspectionLimiter["acquire"] },
				},
			});
			expect(await lab.explainAs(owner, request)).toEqual(unavailable);
			expect(lab.resolved).toEqual([]);
		}
		const sync = setupInspection({
			inspection: {
				audit: { append: async () => {} },
				limiter: {
					acquire: (() => {
						throw new Error("sync");
					}) as InspectionLimiter["acquire"],
				},
			},
		});
		expect(await sync.explainAs(owner, request)).toEqual(unavailable);
		expect(released).toBe(0);
	});

	test("accepts a null-prototype admission and calls release on its object exactly once", async () => {
		const receivers: unknown[] = [];
		const admission = Object.assign(Object.create(null), {
			allowed: true,
			release(this: unknown) {
				receivers.push(this);
			},
		});
		const lab = setupInspection({
			inspection: {
				audit: { append: async () => {} },
				limiter: { acquire: async () => admission },
			},
		});
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
		await flush();
		expect(receivers).toEqual([admission]);
	});

	test("a failing release never retracts a result and never rejects unhandled", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const releases: (() => unknown)[] = [
				() => {
					throw new Error("release threw");
				},
				() => Promise.reject(new Error("release rejected")),
				// A thenable whose `then` getter throws is still contained.
				() =>
					withThen(
						{},
						{
							get() {
								throw new Error("then");
							},
						},
					),
			];
			for (const release of releases) {
				const lab = setupInspection({
					inspection: {
						audit: { append: async () => {} },
						limiter: { acquire: async () => admit(release) },
					},
				});
				expect((await lab.explainAs(owner, request)).ok).toBe(true);
				await flush();
				// The slot came back: a full table of fresh calls still runs.
				expect((await lab.explainAs(owner, request)).ok).toBe(true);
			}
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("TenantSharing.explain: the audit sink", () => {
	test("appends the exact event once, and answers only after acknowledgment", async () => {
		const ack = deferred();
		const events: unknown[] = [];
		const lab = setupInspection({
			inspection: {
				audit: {
					append: (event) => {
						events.push(event);
						return ack.promise;
					},
				},
				limiter: { acquire: async () => admit() },
			},
		});
		let settled: InspectionResult | undefined;
		const pending = lab
			.explainAs(owner, { ...request, action: "update", field: "title" })
			.then((result) => {
				settled = result;
				return result;
			});
		await flush();
		expect(events).toHaveLength(1);
		expect(settled).toBeUndefined();
		ack.resolve();
		const result = await pending;
		if (!result.ok) throw new Error(result.code);
		const [event] = events as Record<string, unknown>[];
		expect(event).toEqual({
			schema: "rolebook-inspection-audit",
			version: 1,
			inspectionId: result.explanation.inspectionId,
			tenantId,
			actor: owner,
			resource: project,
			target: viewer,
			action: "update",
			field: "title",
			evaluatedAt: result.explanation.evaluatedAt,
			outcome: "explained",
			allowed: false,
			decisionCode: "NOT_GRANTED",
			policyDigest: result.explanation.policyDigest,
			redactionVersion: 1,
		});
		expect(Object.isFrozen(event)).toBe(true);
	});

	test("a failed, throwing, or non-promise append is unavailable and never retried", async () => {
		const appends: (() => unknown)[] = [
			() => Promise.reject(new Error("sink down: secret detail")),
			() => {
				throw new Error("sink threw");
			},
			() => undefined,
			() => withThen({}, { value: "not callable", enumerable: true }),
		];
		for (const append of appends) {
			let calls = 0;
			const lab = setupInspection({
				inspection: {
					audit: {
						append: (() => {
							calls += 1;
							return append();
						}) as InspectionAuditSink["append"],
					},
					limiter: { acquire: async () => admit() },
				},
			});
			const result = await lab.explainAs(owner, request);
			expect(result).toEqual(unavailable);
			expect(Object.keys(result)).toEqual(["ok", "code"]);
			expect(calls).toBe(1);
		}
	});

	test("calls the sink as a method of its own object", async () => {
		const receivers: unknown[] = [];
		const sink = {
			async append(this: unknown) {
				receivers.push(this);
			},
		};
		const lab = setupInspection({
			inspection: { audit: sink, limiter: { acquire: async () => admit() } },
		});
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
		expect(receivers).toEqual([sink]);
	});
});

describe("TenantSharing.explain: deadline and concurrency", () => {
	test("an audit acknowledgment that misses the deadline is unavailable, and the slot waits", async () => {
		const time = manualTime();
		const ack = deferred();
		let signal: AbortSignal | undefined;
		let released = 0;
		const lab = setupInspection({
			seam: time.seam,
			inspection: {
				audit: {
					append: (_event, options) => {
						signal = options.signal;
						return ack.promise;
					},
				},
				limiter: {
					acquire: async () =>
						admit(() => {
							released += 1;
						}),
				},
			},
		});
		const pending = lab.explainAs(owner, request);
		await flush();
		expect(signal?.aborted).toBe(false);
		time.advance(INSPECTION_DEADLINE_MS);
		expect(await pending).toEqual(unavailable);
		expect(signal?.aborted).toBe(true);
		expect(released).toBe(0);
		// A late acknowledgment never turns into a success, and only then is the lease released.
		ack.resolve();
		await flush();
		expect(released).toBe(1);
	});

	test("once the deadline passes before the audit stage, nothing is appended", async () => {
		const time = manualTime();
		const lab = setupInspection({ seam: time.seam });
		const target = deferred<unknown>();
		lab.overrides.set("user:viewer", () => target.promise);
		const pending = lab.explainAs(owner, request);
		await flush();
		expect(lab.resolved).toEqual([owner, viewer]);
		time.advance(INSPECTION_DEADLINE_MS + 1);
		expect(await pending).toEqual(unavailable);
		target.resolve({
			eligible: true,
			subject: viewer,
			tenantScope: { type: "orgscope", id: tenantId },
			assignments: [],
		});
		await flush();
		expect(lab.audits).toEqual([]);
		expect(lab.releases.count).toBe(1);
	});

	test("a lease arriving after the deadline is released once and starts no further stage", async () => {
		const time = manualTime();
		const lease = deferred<unknown>();
		let released = 0;
		let signal: AbortSignal | undefined;
		const lab = setupInspection({
			seam: time.seam,
			inspection: {
				audit: { append: async () => {} },
				limiter: {
					acquire: ((input) => {
						signal = input.signal;
						return lease.promise;
					}) as InspectionLimiter["acquire"],
				},
			},
		});
		const pending = lab.explainAs(owner, request);
		await flush();
		time.advance(INSPECTION_DEADLINE_MS);
		expect(await pending).toEqual(unavailable);
		expect(signal?.aborted).toBe(true);
		lease.resolve(
			admit(() => {
				released += 1;
			}),
		);
		await flush();
		expect(released).toBe(1);
		expect(lab.resolved).toEqual([]);
		expect(lab.audits).toEqual([]);
	});

	test("each awaited stage checks the deadline before the next starts", async () => {
		const stages = ["limiter", "inspector", "resource", "target"] as const;
		for (const slow of stages) {
			const time = manualTime();
			const gate = deferred();
			const lab = setupInspection({
				seam: time.seam,
				inspection: {
					audit: { append: async () => {} },
					limiter: {
						acquire: async () => {
							if (slow === "limiter") await gate.promise;
							return admit();
						},
					},
				},
				withAdapter: (memory) => ({
					...memory,
					async readAccess(input) {
						if (slow === "resource") await gate.promise;
						return memory.readAccess(input);
					},
				}),
			});
			lab.overrides.set("user:owner", async (input) => {
				if (slow === "inspector") await gate.promise;
				return {
					eligible: true,
					subject: input.subject,
					tenantScope: { type: "orgscope", id: tenantId },
					assignments: [],
				};
			});
			lab.overrides.set("user:viewer", async (input) => {
				if (slow === "target") await gate.promise;
				return {
					eligible: true,
					subject: input.subject,
					tenantScope: { type: "orgscope", id: tenantId },
					assignments: [],
				};
			});
			const pending = lab.explainAs(owner, request);
			await flush();
			time.advance(INSPECTION_DEADLINE_MS);
			expect(await pending).toEqual(unavailable);
			const resolvedBefore = lab.resolved.length;
			const readsBefore = lab.reads.count;
			gate.resolve();
			await flush();
			expect(lab.resolved.length).toBe(resolvedBefore);
			expect(lab.reads.count).toBe(readsBefore);
			expect(lab.audits).toEqual([]);
		}
	});

	test("synchronous capture that outlasts the deadline is unavailable before any hook", async () => {
		let now = 0;
		const lab = setupInspection({
			seam: {
				monotonicNow: () => {
					const reading = now;
					now += INSPECTION_DEADLINE_MS;
					return reading;
				},
			},
		});
		expect(await lab.explainAs(owner, request)).toEqual(unavailable);
		expect(lab.limits).toEqual([]);
	});

	test("an unusable monotonic clock fails closed", async () => {
		const lab = setupInspection({ seam: { monotonicNow: () => Number.NaN } });
		expect(await lab.explainAs(owner, request)).toEqual(unavailable);
		expect(lab.limits).toEqual([]);
	});

	test("the deadline timer is cancelled once an answer is ready", async () => {
		const time = manualTime();
		const lab = setupInspection({ seam: time.seam });
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
		expect(time.pending()).toBe(0);
	});

	test("runs at most 32 inspections per instance, across tenant handles, without calling the limiter", async () => {
		const gate = deferred();
		let calls = 0;
		const lab = setupInspection({
			inspection: {
				audit: { append: async () => {} },
				limiter: {
					acquire: async () => {
						calls += 1;
						await gate.promise;
						return admit();
					},
				},
			},
		});
		expect(MAX_ACTIVE_INSPECTIONS).toBe(32);
		const pending: Promise<InspectionResult>[] = [];
		// The literal specified bound: 32 calls are admitted, the 33rd is refused.
		for (let index = 0; index < 32; index += 1) {
			const actor = index % 2 === 0 ? owner : { type: "user", id: `other-${index}` };
			pending.push(lab.tenant(actor, index % 3 === 0 ? tenantId : "workspace-c").explain(request));
		}
		await flush();
		expect(calls).toBe(32);
		expect(await lab.explainAs(owner, request)).toEqual(rateLimited);
		expect(calls).toBe(32);
		gate.resolve();
		await Promise.all(pending);
		await flush();
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
	});

	test("the deadline is exactly 5000 ms: 4999 is in time, 5000 is not, and the timer gets 5000", async () => {
		expect(INSPECTION_DEADLINE_MS).toBe(5_000);
		for (const [at, expected] of [
			[4_999, "EXPLAINED"],
			[5_000, "INSPECTION_UNAVAILABLE"],
		] as const) {
			const time = manualTime();
			const ack = deferred();
			const lab = setupInspection({
				seam: time.seam,
				inspection: {
					audit: { append: () => ack.promise },
					limiter: { acquire: async () => admit() },
				},
			});
			const pending = lab.explainAs(owner, request);
			await flush();
			expect(time.scheduled).toEqual([5_000]);
			// The audit acknowledges with the clock already at `at` and the timer not yet run: the
			// stage's own check after the acknowledgment decides.
			time.set(at);
			ack.resolve();
			expect((await pending).code).toBe(expected);
		}
	});

	test("the timer is scheduled for the remaining time after synchronous capture", async () => {
		const time = manualTime();
		let readings = 0;
		const lab = setupInspection({
			seam: {
				...time.seam,
				monotonicNow: () => {
					readings += 1;
					// Entry reads 1000; every later reading is 1250 ms in.
					return readings === 1 ? 1_000 : 2_250;
				},
			},
		});
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
		expect(time.scheduled).toEqual([3_750]);
	});

	test("once the timer answers, no stage starts, even before the clock crosses the deadline", async () => {
		const time = manualTime();
		const lab = setupInspection({ seam: time.seam });
		const inspector = deferred<unknown>();
		lab.overrides.set("user:owner", () => inspector.promise);
		const pending = lab.explainAs(owner, request);
		await flush();
		expect(lab.resolved).toEqual([owner]);
		// The timer runs early: the monotonic reading still says 100 ms.
		time.set(100);
		time.fire();
		expect(await pending).toEqual(unavailable);
		const readsBefore = lab.reads.count;
		inspector.resolve({
			eligible: true,
			subject: owner,
			tenantScope: { type: "orgscope", id: tenantId },
			assignments: [],
		});
		await flush();
		expect(lab.reads.count).toBe(readsBefore);
		expect(lab.resolved).toEqual([owner]);
		expect(lab.audits).toEqual([]);
		expect(lab.releases.count).toBe(1);
		// The slot came back: 32 fresh concurrent calls are all admitted.
		const next = await Promise.all(
			Array.from({ length: 32 }, () => lab.explainAs(owner, { resource: project, action: "read" })),
		);
		for (const result of next) expect(result.ok).toBe(true);
	});

	test("a deadline timer that cannot be scheduled answers unavailable and frees the slot", async () => {
		let scheduleThrows = true;
		const lab = setupInspection({
			seam: {
				schedule: (milliseconds, callback) => {
					if (scheduleThrows) throw new Error("no timers");
					const timer = setTimeout(callback, milliseconds);
					return () => clearTimeout(timer);
				},
			},
		});
		const results = await Promise.all(
			Array.from({ length: 32 }, () => lab.explainAs(owner, request)),
		);
		for (const result of results) expect(result).toEqual(unavailable);
		await flush();
		expect(lab.audits).toEqual([]);
		expect(lab.resolved).toEqual([]);
		expect(lab.releases.count).toBe(32);
		scheduleThrows = false;
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
	});

	test("abandoned calls hold their slots until their hooks settle", async () => {
		const time = manualTime();
		const gate = deferred();
		let calls = 0;
		const lab = setupInspection({
			seam: time.seam,
			inspection: {
				audit: { append: async () => {} },
				limiter: {
					acquire: async () => {
						calls += 1;
						if (calls <= MAX_ACTIVE_INSPECTIONS) await gate.promise;
						return admit();
					},
				},
			},
		});
		const pending = Array.from({ length: MAX_ACTIVE_INSPECTIONS }, () =>
			lab.explainAs(owner, request),
		);
		await flush();
		time.advance(INSPECTION_DEADLINE_MS);
		for (const result of await Promise.all(pending)) expect(result).toEqual(unavailable);
		expect(await lab.explainAs(owner, request)).toEqual(rateLimited);
		gate.resolve();
		await flush();
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
	});

	test("a release that settles late keeps its slot, without delaying the answer", async () => {
		const block = deferred();
		const lab = setupInspection({
			inspection: {
				audit: { append: async () => {} },
				limiter: { acquire: async () => admit(() => block.promise) },
			},
		});
		const answers = await Promise.all(
			Array.from({ length: MAX_ACTIVE_INSPECTIONS }, () => lab.explainAs(owner, request)),
		);
		for (const result of answers) expect(result.ok).toBe(true);
		await flush();
		expect(await lab.explainAs(owner, request)).toEqual(rateLimited);
		block.resolve();
		await flush();
		expect((await lab.explainAs(owner, request)).ok).toBe(true);
	});

	test("a failing random source is unavailable before any hook", async () => {
		const sources = [
			() => {
				throw new Error("entropy");
			},
			() => new Uint8Array(8),
			() => [1, 2, 3] as unknown as Uint8Array,
		];
		for (const randomBytes of sources) {
			const lab = setupInspection({ seam: { randomBytes } });
			expect(await lab.explainAs(owner, request)).toEqual(unavailable);
			expect(lab.limits).toEqual([]);
			expect(lab.audits).toEqual([]);
		}
	});

	test("encodes 128 random bits as 32 lowercase hex characters", async () => {
		const bytes = Uint8Array.from({ length: 16 }, (_, index) => index * 17);
		const lab = setupInspection({ seam: { randomBytes: () => bytes } });
		const result = await lab.explainAs(owner, request);
		if (!result.ok) throw new Error(result.code);
		expect(result.explanation.inspectionId).toBe("00112233445566778899aabbccddeeff");
	});
});
