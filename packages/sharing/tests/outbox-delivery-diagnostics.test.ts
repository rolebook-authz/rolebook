import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	createOutboxDeliveryWorker,
	type OutboxDeliveryClaim,
	type OutboxDeliveryDecision,
	type OutboxDeliveryDiagnosticsOptions,
	type OutboxDeliveryObservation,
	type OutboxDeliveryPort,
	type OutboxDeliverySink,
} from "../src/index.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
/** Polls on timer turns; no fixed sleep decides an assertion. */
async function waitFor(condition: () => boolean) {
	for (let turn = 0; turn < 2000; turn++) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	throw new Error("condition not reached");
}
const turns = async (count: number) => {
	for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setTimeout(resolve, 1));
};
const SECRETS = [
	"env-SECRET",
	"tenant-SECRET",
	"event-SECRET",
	"gen-SECRET",
	"kind-SECRET",
	"payload-SECRET",
	"reason-SECRET",
	"exception-SECRET",
	"claim-SECRET",
];
const claim = (id: string): OutboxDeliveryClaim =>
	Object.freeze({
		eventId: `event-SECRET-${id}`,
		kind: "kind-SECRET",
		payload: Object.freeze({ tenantId: "tenant-SECRET", body: "payload-SECRET" }),
		deliveryToken: Object.freeze({
			environmentId: "env-SECRET",
			eventId: `event-SECRET-${id}`,
			generation: "gen-SECRET",
		}),
	});
function fixture(
	deliver: OutboxDeliverySink = async () => ({ status: "delivered" }),
	claims: readonly OutboxDeliveryClaim[] = [claim("a")],
) {
	const calls: string[] = [];
	const control = { claimError: undefined as Error | undefined };
	const port: OutboxDeliveryPort = {
		async claim() {
			calls.push("claim");
			if (control.claimError) throw control.claimError;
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
			return token;
		},
	};
	const make = (...diagnostics: [OutboxDeliveryDiagnosticsOptions?]) =>
		createOutboxDeliveryWorker({
			outbox: port,
			deliver,
			batchSize: 4,
			leaseMs: 30000,
			deliveryTimeoutMs: 10000,
			...(diagnostics.length ? { diagnostics: diagnostics[0] } : {}),
		});
	return { calls, port, control, make };
}
const mixedSink: OutboxDeliverySink = async (event) => {
	if (event.eventId.endsWith("a")) return { status: "delivered" };
	if (event.eventId.endsWith("b")) return { status: "retry", delayMs: 7 };
	if (event.eventId.endsWith("c")) return { status: "quarantine", reason: "reason-SECRET" };
	throw new Error("exception-SECRET");
};
const mixedClaims = [claim("a"), claim("b"), claim("c"), claim("d")];

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
	unhandled = [];
	process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
	await turns(2);
	process.off("unhandledRejection", onUnhandled);
	expect(unhandled).toEqual([]);
});

describe("outbox delivery diagnostics", () => {
	test("retry and quarantine require delivery attention even after successful settlement", async () => {
		for (const decision of [
			{ status: "retry", delayMs: 10 },
			{ status: "quarantine", reason: "operator action needed" },
		] as const) {
			const worker = fixture(async () => decision).make();
			await worker.runOnce();
			expect(worker.diagnostics().lastRun?.result).toBe("completed");
			expect(worker.diagnostics().delivery).toBe("attention");
		}
		const empty = fixture(async () => ({ status: "delivered" }), []).make();
		await empty.runOnce();
		expect(empty.diagnostics().delivery).toBe("clear");
	});
	test("observations and snapshots carry enums and counts only, never identities or text", async () => {
		const seen: OutboxDeliveryObservation[] = [];
		const f = fixture(mixedSink, mixedClaims);
		const worker = f.make({ observe: (observation) => void seen.push(observation) });
		await worker.runOnce();
		f.control.claimError = new Error("claim-SECRET");
		await expect(worker.runOnce()).rejects.toThrow("reconcile possible committed leases");
		await waitFor(() => seen.length === 2);

		expect(seen[0]).toEqual({
			type: "run",
			sequence: 1,
			result: "completed",
			claimed: 4,
			acknowledged: 1,
			retried: 1,
			quarantined: 1,
			stale: 0,
			unresolved: 1,
			unresolvedReasons: {
				"sink-error": 1,
				"invalid-result": 0,
				"sink-unresolved": 0,
				aborted: 0,
				timeout: 0,
				"settlement-error": 0,
			},
		});
		expect(seen[1]).toMatchObject({ sequence: 2, result: "claim-failed", claimed: 0 });
		const snapshot = worker.diagnostics();
		const text = JSON.stringify([seen, snapshot]);
		for (const secret of SECRETS) expect(text).not.toContain(secret);
		// Every leaf is a number or one of a closed set of words.
		const leaves: unknown[] = [];
		const walk = (value: unknown) =>
			value && typeof value === "object" ? Object.values(value).forEach(walk) : leaves.push(value);
		walk([seen, snapshot]);
		for (const leaf of leaves)
			expect(typeof leaf === "number" || leaf === null || /^[a-z-]+$/.test(String(leaf))).toBe(
				true,
			);
	});

	test("observations are immutable captured values shared with the snapshot", async () => {
		let received: OutboxDeliveryObservation | undefined;
		const worker = fixture(mixedSink, mixedClaims).make({
			observe(observation) {
				received = observation;
				expect(() => {
					(observation as { acknowledged: number }).acknowledged = 99;
				}).toThrow();
				expect(() => {
					(observation.unresolvedReasons as Record<string, number>)["sink-error"] = 99;
				}).toThrow();
			},
		});
		await worker.runOnce();
		await waitFor(() => received !== undefined);
		const snapshot = worker.diagnostics();
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot.totals.runs)).toBe(true);
		expect(Object.isFrozen(snapshot.observation)).toBe(true);
		expect(snapshot.lastRun).toEqual(received ?? null);
		expect(received).toBeDefined();
		expect(snapshot.lastRun?.acknowledged).toBe(1);
		expect(snapshot.totals.unresolved["sink-error"]).toBe(1);
		// A snapshot is a copy: later runs do not change an earlier snapshot.
		await worker.runOnce();
		expect(snapshot.totals.claimed).toBe(4);
		expect(worker.diagnostics().totals.claimed).toBe(8);
	});

	test("delivery results and storage calls are identical with absent, failing or stuck observers", async () => {
		const run = async (diagnostics?: OutboxDeliveryDiagnosticsOptions) => {
			const f = fixture(mixedSink, mixedClaims);
			const worker = f.make(diagnostics);
			const first = await worker.runOnce();
			await turns(3);
			const second = await worker.runOnce();
			return { first, second, calls: f.calls };
		};
		const baseline = await run();
		const variants: OutboxDeliveryDiagnosticsOptions[] = [
			{ observe: () => {} },
			{
				observe: () => {
					throw new Error("observer-SECRET");
				},
			},
			{ observe: () => Promise.reject(new Error("observer-SECRET")) },
			{ observe: () => new Promise<void>(() => {}), observerTimeoutMs: 1, queueLimit: 1 },
		];
		for (const diagnostics of variants) expect(await run(diagnostics)).toEqual(baseline);
	});

	test("the observer runs after runOnce resolves, never inside the pass", async () => {
		let observed = 0;
		const worker = fixture().make({
			observe() {
				observed++;
				const end = performance.now() + 20;
				while (performance.now() < end) {
					/* A slow synchronous observer. */
				}
			},
		});
		const result = await worker.runOnce();
		expect(result.outcomes[0]?.status).toBe("acknowledged");
		expect(observed).toBe(0);
		await waitFor(() => observed === 1);
	});

	test("sync throw, rejection and hostile thenables count as failures without unhandled rejections", async () => {
		// oxlint-disable-next-line unicorn/no-thenable -- a hostile thenable is the input under test
		const hostile = Object.defineProperty({}, "then", {
			get() {
				throw new Error("then-SECRET");
			},
		});
		const behaviours: (() => unknown)[] = [
			() => {
				throw new Error("sync-SECRET");
			},
			() => Promise.reject(new Error("async-SECRET")),
			() => hostile,
			() => ({
				// oxlint-disable-next-line unicorn/no-thenable -- a rejecting thenable is the input under test
				then: (_: unknown, reject: (e: unknown) => void) => reject("thenable-SECRET"),
			}),
		];
		let index = 0;
		const worker = fixture().make({
			observe: () => behaviours[index++]?.() as never,
		});
		for (let i = 0; i < behaviours.length; i++) await worker.runOnce();
		await waitFor(() => worker.diagnostics().observation.failed === 4);
		const { observation } = worker.diagnostics();
		expect(observation).toMatchObject({
			status: "degraded",
			completed: 0,
			failed: 4,
			timedOut: 0,
			dropped: 0,
			queued: 0,
			outstanding: 0,
		});
		expect(JSON.stringify(worker.diagnostics())).not.toContain("SECRET");
		expect(worker.diagnostics().delivery).toBe("clear");
	});

	test("a stuck observer is timed out once, keeps one outstanding call and a bounded queue", async () => {
		const stuck = deferred<undefined>();
		const sequences: number[] = [];
		const argumentCounts: number[] = [];
		const f = fixture();
		const worker = f.make({
			queueLimit: 3,
			observerTimeoutMs: 5,
			observe(...args) {
				const [observation] = args;
				sequences.push(observation.sequence);
				argumentCounts.push(args.length);
				return observation.sequence === 1 ? stuck.promise : undefined;
			},
		});
		await worker.runOnce();
		await waitFor(() => sequences.length === 1);
		for (let i = 0; i < 10; i++)
			expect((await worker.runOnce()).outcomes[0]?.status).toBe("acknowledged");
		await waitFor(() => worker.diagnostics().observation.timedOut === 1);
		await turns(10);

		// Timeout is reporting only: the call was given no cancellation handle and is still pinned.
		expect(sequences).toEqual([1]);
		expect(argumentCounts).toEqual([1]);
		const during = worker.diagnostics();
		expect(during.observation).toMatchObject({
			status: "stalled",
			outstanding: 1,
			queued: 3,
			dropped: 7,
			timedOut: 1,
			completed: 0,
		});
		// Observation trouble is reported apart from delivery, which stays clear and runnable.
		expect(during.worker).toBe("idle");
		expect(during.delivery).toBe("clear");
		expect(during.totals.runs.completed).toBe(11);
		expect(f.calls.filter((call) => call === "ack")).toHaveLength(11);

		stuck.resolve(undefined);
		await waitFor(() => worker.diagnostics().observation.completed === 3);
		// The newest three survived; the gap from 1 to 9 shows the drops.
		expect(sequences).toEqual([1, 9, 10, 11]);
		expect(argumentCounts).toEqual([1, 1, 1, 1]);
		expect(worker.diagnostics().observation).toMatchObject({
			status: "healthy",
			outstanding: 0,
			queued: 0,
			timedOut: 1,
		});
	});

	test("a never-settling observer retains at most queueLimit observations under sustained runs", async () => {
		let calls = 0;
		const worker = fixture().make({
			queueLimit: 2,
			observerTimeoutMs: 1,
			observe: () => {
				calls++;
				return new Promise<void>(() => {});
			},
		});
		for (let round = 0; round < 20; round++) {
			for (let i = 0; i < 25; i++) await worker.runOnce();
			await turns(1);
			const { observation } = worker.diagnostics();
			expect(observation.queued).toBeLessThanOrEqual(2);
			expect(observation.outstanding).toBe(1);
		}
		expect(calls).toBe(1);
		const { observation, totals } = worker.diagnostics();
		expect(totals.runs.completed).toBe(500);
		expect(observation.dropped).toBe(500 - 1 - 2);
		expect(observation.status).toBe("stalled");
	});

	test("reentrant observers are never invoked concurrently and their runs are observed", async () => {
		let active = 0,
			maxActive = 0,
			invocations = 0;
		const outstandingSeen: number[] = [];
		const f = fixture();
		const worker = f.make({
			async observe(observation) {
				invocations++;
				active++;
				maxActive = Math.max(maxActive, active);
				outstandingSeen.push(worker.diagnostics().observation.outstanding);
				if (observation.sequence < 5) await worker.runOnce();
				active--;
			},
		});
		await worker.runOnce();
		await waitFor(() => invocations === 5 && active === 0);
		await turns(3);
		expect(invocations).toBe(5);
		expect(maxActive).toBe(1);
		expect(outstandingSeen.every((value) => value === 1)).toBe(true);
		expect(worker.diagnostics().totals.runs.completed).toBe(5);
		expect(f.calls.filter((call) => call === "claim")).toHaveLength(5);
	});

	test("busy refusal and detached sinks are local delivery attention, not observation trouble", async () => {
		const gate = deferred<OutboxDeliveryDecision>();
		const started = deferred<undefined>();
		const f = fixture(() => {
			started.resolve(undefined);
			return gate.promise;
		});
		const worker = f.make({ observe: () => {} });
		expect(worker.diagnostics()).toMatchObject({
			scope: "worker-local",
			worker: "idle",
			delivery: "no-runs",
			lastRun: null,
		});
		const stop = new AbortController();
		const running = worker.runOnce({ signal: stop.signal });
		await started.promise;
		expect(worker.diagnostics().worker).toBe("running");
		await expect(worker.runOnce()).rejects.toThrow("busy");
		stop.abort();
		expect((await running).stopped).toBe(true);
		await waitFor(() => worker.diagnostics().observation.completed === 2);
		const draining = worker.diagnostics();
		expect(draining).toMatchObject({
			worker: "draining",
			detachedSinks: 1,
			delivery: "attention",
			lastRun: { result: "stopped", unresolved: 1, unresolvedReasons: { aborted: 1 } },
			observation: { status: "healthy" },
		});
		expect(draining.totals.runs).toMatchObject({ busy: 1, stopped: 1 });
		gate.resolve({ status: "delivered" });
		await waitFor(() => worker.diagnostics().worker === "idle");
		expect(f.calls).toEqual(["claim"]);
		expect((await worker.runOnce()).outcomes[0]?.status).toBe("acknowledged");
		expect(worker.diagnostics().delivery).toBe("clear");
	});

	test("run results distinguish invalid input, claim overflow and stale settlement", async () => {
		const f = fixture(undefined, [claim("a"), claim("b"), claim("c"), claim("d"), claim("e")]);
		const worker = f.make();
		await expect(worker.runOnce({ signal: {} as AbortSignal })).rejects.toThrow("AbortSignal");
		expect(worker.diagnostics().lastRun?.result).toBe("invalid-input");
		await expect(worker.runOnce()).rejects.toThrow("batch bound");
		await turns(1);
		expect(worker.diagnostics().lastRun?.result).toBe("claim-overflow");
		const g = fixture();
		g.port.acknowledge = async () => false;
		const staleWorker = g.make();
		await staleWorker.runOnce();
		expect(staleWorker.diagnostics()).toMatchObject({
			delivery: "attention",
			lastRun: { result: "completed", stale: 1 },
			observation: { status: "disabled", queueLimit: 0, queued: 0 },
		});
	});

	test("on Node, an observer timing out runs no observer-supplied code and cannot crash the process", () => {
		const script = fileURLToPath(
			new URL("./outbox-delivery-diagnostics.node-smoke.ts", import.meta.url),
		);
		const preload = new URL("./node-resolve-rolebook.ts", import.meta.url).href;
		const ran = spawnSync("node", ["--experimental-strip-types", "--import", preload, script], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8",
			timeout: 30000,
		});
		expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0);
		expect(JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "null")).toEqual({
			argumentCounts: [1, 1],
			stalled: { status: "stalled", outstanding: 1, timedOut: 1, queued: 1 },
			recovered: { status: "healthy", outstanding: 0, timedOut: 1, completed: 1 },
		});
	});

	test("on Node, a floating failed run is exactly one unhandled rejection with or without an observer", () => {
		const script = fileURLToPath(
			new URL("./outbox-delivery-unhandled.node-smoke.ts", import.meta.url),
		);
		const preload = new URL("./node-resolve-rolebook.ts", import.meta.url).href;
		const ran = spawnSync("node", ["--experimental-strip-types", "--import", preload, script], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8",
			timeout: 30000,
		});
		expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0);
		const expected = {
			floating: 1,
			floatingIsClaimError: true,
			awaitedUnhandled: 0,
			identical: true,
		};
		expect(JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "null")).toEqual({
			absent: expected,
			observer: expected,
		});
	});

	test("an awaited failure rethrows the identical exception with or without diagnostics", async () => {
		for (const diagnostics of [undefined, { observe: () => {} }]) {
			const sentinel = new Error("sentinel");
			const worker = diagnostics ? fixture().make(diagnostics) : fixture().make();
			let caught: unknown;
			try {
				await worker.runOnce({
					get signal(): AbortSignal {
						throw sentinel;
					},
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(sentinel);
			expect(worker.diagnostics().lastRun?.result).toBe("invalid-input");
		}
	});

	test("malformed claim results are blamed on the claim stage, not on caller input", async () => {
		const malformed: unknown[] = [undefined, null, {}, "rows", [null]];
		for (const value of malformed) {
			const f = fixture();
			f.port.claim = async () => value as readonly OutboxDeliveryClaim[];
			const plain = f.make();
			const observed = f.make({ observe: () => {} });
			const without = await plain.runOnce().then(
				() => undefined,
				(error: unknown) => error,
			);
			const withDiagnostics = await observed.runOnce().then(
				() => undefined,
				(error: unknown) => error,
			);
			// Same failure surface as before diagnostics existed.
			expect(withDiagnostics).toBeInstanceOf(Error);
			expect(String(withDiagnostics)).toBe(String(without));
			for (const worker of [plain, observed])
				expect(worker.diagnostics()).toMatchObject({
					delivery: "attention",
					lastRun: { result: "claim-failed", claimed: 0 },
					totals: { runs: { "claim-failed": 1, "invalid-input": 0 } },
				});
		}
	});

	test("a synchronous observer that overruns its budget counts one timeout, not a completion", async () => {
		const worker = fixture().make({
			observerTimeoutMs: 1,
			observe() {
				const start = performance.now();
				while (performance.now() - start < 15) {
					/* CPU-bound: settles before the timeout timer can run. */
				}
			},
		});
		await worker.runOnce();
		await waitFor(
			() =>
				worker.diagnostics().observation.outstanding === 0 &&
				worker.diagnostics().observation.timedOut > 0,
		);
		await turns(5);
		expect(worker.diagnostics().observation).toMatchObject({
			status: "degraded",
			outstanding: 0,
			timedOut: 1,
			completed: 0,
			failed: 0,
		});
		// A later prompt call recovers the status; the timeout total is durable.
		const quick = fixture().make({ observerTimeoutMs: 1000, observe: () => {} });
		await quick.runOnce();
		await waitFor(() => quick.diagnostics().observation.completed === 1);
		expect(quick.diagnostics().observation).toMatchObject({ status: "healthy", timedOut: 0 });
	});

	test("an async observer timed out by the timer is not counted again when it settles late", async () => {
		const late = deferred<undefined>();
		const worker = fixture().make({ observerTimeoutMs: 2, observe: () => late.promise });
		await worker.runOnce();
		await waitFor(() => worker.diagnostics().observation.timedOut === 1);
		late.resolve(undefined);
		await waitFor(() => worker.diagnostics().observation.outstanding === 0);
		expect(worker.diagnostics().observation).toMatchObject({
			status: "degraded",
			timedOut: 1,
			completed: 0,
			failed: 0,
		});
	});

	test("the observer is called as a plain function; callers bind methods themselves", async () => {
		const receivers: unknown[] = [];
		const worker = fixture().make({
			observe(this: unknown) {
				receivers.push(this);
			},
		});
		await worker.runOnce();
		await waitFor(() => receivers.length === 1);
		expect(receivers).toEqual([undefined]);
		class Metrics {
			runs = 0;
			observe() {
				this.runs++;
			}
		}
		const metrics = new Metrics();
		const bound = fixture().make({ observe: metrics.observe.bind(metrics) });
		await bound.runOnce();
		await waitFor(() => metrics.runs === 1);
		expect(bound.diagnostics().observation.failed).toBe(0);
	});

	test("options are validated and captured at construction, before any claim", async () => {
		const f = fixture();
		const observe = () => {};
		const invalid: unknown[] = [
			null,
			1,
			{},
			{ observe: 1 },
			{ observe, queueLimit: 0 },
			{ observe, queueLimit: 1025 },
			{ observe, queueLimit: 1.5 },
			{ observe, queueLimit: Number.NaN },
			{ observe, observerTimeoutMs: 0 },
			{ observe, observerTimeoutMs: 60001 },
			{ observe, observerTimeoutMs: Infinity },
			{ observe, queueLimit: null },
			{ observe, observerTimeoutMs: null },
			{ observe, queuelimit: 8 },
			{ observe, timeoutMs: 8 },
			{ observe, [Symbol("extra")]: true },
			Object.defineProperty({}, "observe", {
				get() {
					throw new Error("getter");
				},
				enumerable: true,
			}),
		];
		for (const diagnostics of invalid)
			expect(() => f.make(diagnostics as OutboxDeliveryDiagnosticsOptions)).toThrow(
				"Invalid outbox delivery diagnostics options",
			);
		expect(f.calls).toEqual([]);
		expect(f.make().diagnostics().observation.status).toBe("disabled");
		const options = { observe, queueLimit: 1024, observerTimeoutMs: 60000 };
		const worker = f.make(options);
		options.queueLimit = 1;
		options.observe = () => {
			throw new Error("replaced");
		};
		expect(worker.diagnostics().observation).toMatchObject({ status: "healthy", queueLimit: 1024 });
		expect(f.make({ observe }).diagnostics().observation.queueLimit).toBe(64);
		// An explicitly undefined optional value is the same as omitting it.
		expect(
			f
				.make({ observe, queueLimit: undefined } as unknown as OutboxDeliveryDiagnosticsOptions)
				.diagnostics().observation.queueLimit,
		).toBe(64);
		await worker.runOnce();
		await waitFor(() => worker.diagnostics().observation.completed === 1);
		expect(worker.diagnostics().observation.failed).toBe(0);
	});
});
