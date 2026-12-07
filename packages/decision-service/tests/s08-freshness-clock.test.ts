import { afterEach, describe, expect, test } from "bun:test";
import type { AuthorityLoadResult, CredentialIdentity } from "../src/index.js";
import {
	batchEnvelope,
	batchPath,
	checkPath,
	chunkStream,
	cleanup,
	deferred,
	documentObject,
	envelope,
	fakeVerifier,
	item,
	p1,
	post,
	send,
	setup,
	sleep,
	until,
	type Deferred,
	type Harness,
} from "./helpers.js";

afterEach(cleanup);

describe("S08 fact freshness", () => {
	test("a future observedAt is authority_unavailable", async () => {
		const harness = setup();
		harness.answer = () => ({ observedAtMs: harness.clock.wall + 1 });
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([503, "authority_unavailable"]);
	});

	test("maxFactAgeMs is exact: equal age is fresh, one millisecond more is stale", async () => {
		const harness = setup();
		harness.answer = () => ({ observedAtMs: harness.clock.wall - 5000 });
		const fresh = await send(harness, checkPath(), envelope());
		expect(fresh.status).toBe(200);
		expect(fresh.body["consistency"]).toEqual({
			kind: "captured_inputs",
			observedAtMs: harness.clock.wall - 5000,
			evaluatedAtMs: harness.clock.wall,
		});
		harness.answer = () => ({ observedAtMs: harness.clock.wall - 5001 });
		const stale = await send(harness, checkPath(), envelope());
		expect([stale.status, stale.body["error"]]).toEqual([503, "authority_unavailable"]);
	});

	test("maxFactAgeMs 0 admits only a same-millisecond observation", async () => {
		const harness = setup({ maxFactAgeMs: 0 });
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
		harness.answer = () => ({ observedAtMs: harness.clock.wall - 1 });
		expect((await send(harness, checkPath(), envelope())).status).toBe(503);
	});

	test("a document fresh at validation but stale by response time is refused", async () => {
		const harness = setup();
		const now = harness.clock.wall;
		harness.answer = () => {
			// Validation and evaluatedAt read `now`; the final guard reads now + 2.
			harness.clock.atWallRead(3, () => {
				harness.clock.wall = now + 2;
			});
			return { observedAtMs: now - 4999 };
		};
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([503, "authority_unavailable"]);
		expect(harness.diagnostics.map((event) => event.category)).toEqual(["freshness_final"]);
	});

	test("in a batch, a stale or future document affects only its item", async () => {
		const harness = setup();
		harness.answer = (input) =>
			input.itemId === "stale"
				? { observedAtMs: harness.clock.wall - 6000 }
				: input.itemId === "future"
					? { observedAtMs: harness.clock.wall + 10 }
					: {};
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "stale", check: item() },
				{ id: "ok", check: item() },
				{ id: "future", check: item() },
			]),
		);
		expect(status).toBe(200);
		const results = body["results"] as { id: string; result: Record<string, unknown> }[];
		expect(results[0]?.result).toEqual({ kind: "no_decision", error: "authority_unavailable" });
		expect(results[1]?.result["code"]).toBe("ALLOWED");
		expect(results[2]?.result).toEqual({ kind: "no_decision", error: "authority_unavailable" });
	});

	test("in a batch, staleness discovered at response time also affects only its item", async () => {
		const events: import("@rolebook/core").DecisionEvent[] = [];
		const harness = setup({
			extraConfig: {
				decisionTelemetry: {
					sink: { append: (event: import("@rolebook/core").DecisionEvent) => events.push(event) },
				},
			},
		});
		const now = harness.clock.wall;
		const late = deferred<AuthorityLoadResult>();
		harness.answer = (input) =>
			input.itemId === "old" ? { observedAtMs: now - 5000 } : late.promise;
		const pending = send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "old", check: item() },
				{ id: "new", check: item() },
			]),
		);
		await until(() => harness.calls.length === 2);
		await sleep(5);
		// "old" was exactly at its age limit when validated; one wall millisecond later it is not.
		harness.clock.wall = now + 1;
		late.resolve({
			kind: "complete",
			bytes: p1(documentObject(harness.calls[1] as never, {}, harness.clock)),
		});
		const { status, body } = await pending;
		expect(status).toBe(200);
		const results = body["results"] as { id: string; result: Record<string, unknown> }[];
		expect(results[0]?.result).toEqual({ kind: "no_decision", error: "authority_unavailable" });
		expect(results[1]?.result["code"]).toBe("ALLOWED");
		await until(() => events.length === 2);
		expect(events.map((e) => e.code)).toEqual(["AUTHORITY_UNAVAILABLE", "ALLOWED"]);
	});
});

describe("S08 clocks", () => {
	test("a wall clock moved backwards by the provider is clock_unavailable, never a decision", async () => {
		const harness = setup();
		// The document itself is valid and fresh under the moved clock.
		harness.answer = () => {
			harness.clock.wall -= 1000;
			return {};
		};
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([503, "clock_unavailable"]);
	});

	test("a wall clock moved backwards during authentication is clock_unavailable", async () => {
		const base = fakeVerifier();
		let clock: { wall: number } = { wall: 0 };
		const harness = setup({
			verifier: {
				calls: base.calls,
				verify: async (input: Parameters<typeof base.verify>[0]) => {
					clock.wall -= 1;
					return base.verify(input);
				},
			},
		});
		clock = harness.clock;
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([503, "clock_unavailable"]);
		expect(harness.calls).toHaveLength(0);
	});

	test("a wall clock moved backwards during Core evaluation is clock_unavailable", async () => {
		const harness = setup();
		harness.answer = () => {
			harness.clock.atWallRead(2, () => {
				harness.clock.wall -= 1;
			});
			return {};
		};
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([503, "clock_unavailable"]);
	});

	test("the wall anchor is per request: an earlier request's readings do not bind a later one", async () => {
		const harness = setup();
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
		// A deployment's wall clock may be stepped back between requests (it is not monotonic).
		harness.clock.wall -= 60_000;
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("a backward shared clock invalidates the whole batch", async () => {
		const harness = setup();
		harness.answer = (input) => {
			if (input.itemId === "b") harness.clock.wall -= 1;
			return {};
		};
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "a", check: item() },
				{ id: "b", check: item() },
				{ id: "c", check: item() },
			]),
		);
		expect([status, body["kind"], body["error"]]).toEqual([
			503,
			"no_decision",
			"clock_unavailable",
		]);
	});

	test("unavailable or malformed wall readings are clock_unavailable", async () => {
		for (const reading of [Number.NaN, -1, 1.5, 2 ** 53, "1"]) {
			const harness = setup();
			harness.clock.wallQueue = [reading as number];
			expect((await send(harness, checkPath(), envelope())).body["error"]).toBe(
				"clock_unavailable",
			);
		}
		const harness = setup();
		harness.clock.wallFault = true;
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("clock_unavailable");
	});

	test("a backward or malformed monotonic reading is clock_unavailable at every stage", async () => {
		// Monotonic reads in order: entry, auth watchdog, auth checkpoint, body watchdog(s)...
		for (let failAt = 0; failAt < 12; failAt++) {
			const harness = setup();
			const mono = harness.clock.mono;
			harness.clock.monoQueue = [...Array(failAt).fill(mono), mono - 1];
			const { status, body } = await send(harness, checkPath(), envelope());
			expect([status, body["error"]]).toEqual([503, "clock_unavailable"]);
		}
		for (const reading of [Number.NaN, Number.POSITIVE_INFINITY, -1, "5"]) {
			const harness = setup();
			harness.clock.monoQueue = [reading];
			expect((await send(harness, checkPath(), envelope())).body["error"]).toBe(
				"clock_unavailable",
			);
		}
	});

	test("a monotonic clock that throws is clock_unavailable", async () => {
		const harness = setup();
		harness.clock.monoFault = true;
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("clock_unavailable");
		// It also fails a request that is already past authentication and the body.
		harness.clock.monoFault = false;
		harness.answer = () => {
			harness.clock.monoFault = true;
			return {};
		};
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("clock_unavailable");
	});
});

describe("S08 the final decision point follows every clock callback", () => {
	// Inside a provider's load, the third wall reading after it is the final guard's wall sample;
	// the monotonic reading right after that sample is the final guard's deadline sample.
	async function finalHook(
		effect: (harness: Harness, controller: AbortController) => void,
		viaMonotonic: boolean,
	): Promise<[number, unknown]> {
		const harness = setup();
		const controller = new AbortController();
		harness.answer = () => {
			harness.clock.atWallRead(3, () => {
				if (viaMonotonic) harness.clock.onNextMonoRead = () => effect(harness, controller);
				else effect(harness, controller);
			});
			return {};
		};
		const { status, body } = await send(harness, checkPath(), envelope(), {
			signal: controller.signal,
		});
		return [status, body["kind"] === "decision" ? body["code"] : body["error"]];
	}

	test("a final clock callback that does nothing leaves the decision in place", async () => {
		for (const viaMonotonic of [false, true])
			expect(await finalHook(() => undefined, viaMonotonic)).toEqual([200, "ALLOWED"]);
	});

	test("monotonic time that passes the deadline during the final wall sample is 504", async () => {
		const result = await finalHook((harness) => {
			harness.clock.mono += 3000;
		}, false);
		expect(result).toEqual([504, "deadline_exceeded"]);
	});

	test("close() from a final clock callback is a whole-request 503 service_busy", async () => {
		for (const viaMonotonic of [false, true])
			expect(
				await finalHook((harness) => {
					void harness.service.close();
				}, viaMonotonic),
			).toEqual([503, "service_busy"]);
	});

	test("a client abort from a final clock callback is a whole-request 504", async () => {
		for (const viaMonotonic of [false, true])
			expect(
				await finalHook((_harness, controller) => {
					controller.abort();
				}, viaMonotonic),
			).toEqual([504, "deadline_exceeded"]);
	});

	test("a registry replacement from the final monotonic callback is configuration_changed", async () => {
		const result = await finalHook((harness) => {
			harness.service.replaceRegistry(harness.registry());
		}, true);
		expect(result).toEqual([503, "configuration_changed"]);
	});

	test("a final batch refusal from a clock callback is whole-envelope, with no item results", async () => {
		const harness = setup();
		harness.answer = (input) => {
			if (input.itemId === "b")
				// Reads after the second provider call: validations and evaluations of both items
				// (4), then the final guard's wall sample (5).
				harness.clock.atWallRead(5, () => {
					void harness.service.close();
				});
			return {};
		};
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "a", check: item() },
				{ id: "b", check: item() },
			]),
		);
		expect([status, body["kind"], body["error"]]).toEqual([503, "no_decision", "service_busy"]);
		expect("results" in body).toBe(false);
	});
});

describe("S08 deadlines", () => {
	test("the authentication deadline is 500 ms and maps to 504", async () => {
		const gate = deferred<CredentialIdentity | null>();
		const base = fakeVerifier();
		const harness = setup({
			verifier: {
				calls: base.calls,
				verify: (input: unknown) => {
					base.calls.push(input);
					return gate.promise;
				},
			} as never,
		});
		const pending = send(harness, checkPath(), envelope());
		await until(() => base.calls.length === 1);
		harness.clock.advance(499);
		await new Promise((resolve) => setTimeout(resolve, 40));
		harness.clock.advance(1);
		const { status, body } = await pending;
		expect([status, body["error"]]).toEqual([504, "deadline_exceeded"]);
		gate.resolve(null);
	});

	test("a body that never finishes is a whole-envelope 504 at 2000 ms, also for a batch", async () => {
		for (const path of [checkPath(), batchPath()]) {
			const harness = setup();
			const stream = chunkStream([new TextEncoder().encode("{")], { hang: true });
			const pending = harness.service.fetch(post(path, stream));
			await until(() => harness.verifier.calls.length === 1);
			await new Promise((resolve) => setTimeout(resolve, 5));
			harness.clock.advance(1999);
			await new Promise((resolve) => setTimeout(resolve, 40));
			harness.clock.advance(1);
			const response = await pending;
			expect(response.status).toBe(504);
			expect(((await response.json()) as Record<string, unknown>)["error"]).toBe(
				"deadline_exceeded",
			);
		}
	});

	test("the single overall deadline cuts a provider call that started late", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = () => gate.promise;
		// Body bytes arrive 1500 ms after entry; the provider deadline is clipped to entry + 2000.
		const text = JSON.stringify(envelope());
		const gateBody = deferred<undefined>();
		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				await gateBody.promise;
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			},
		});
		const pending = harness.service.fetch(post(checkPath(), stream));
		// The verifier is called synchronously inside fetch; authentication completes on later
		// microtasks. Let every pending microtask run (the fake clock does not move) so the
		// request is past its 500 ms authentication stage and waiting on the body.
		await until(() => harness.verifier.calls.length === 1);
		await sleep(20);
		expect(harness.calls).toHaveLength(0);
		harness.clock.advance(1500);
		gateBody.resolve(undefined);
		await until(() => harness.calls.length === 1);
		expect(harness.calls[0]?.deadlineMonotonicMs).toBe(harness.clock.mono + 500);
		harness.clock.advance(500);
		const response = await pending;
		expect(response.status).toBe(504);
	});

	test("the batch global deadline fails the whole envelope while items are still held", async () => {
		const harness = setup();
		const gates: Deferred<AuthorityLoadResult>[] = [];
		harness.answer = () => {
			const gate = deferred<AuthorityLoadResult>();
			gates.push(gate);
			return gate.promise;
		};
		const pending = send(
			harness,
			batchPath(),
			batchEnvelope(["a", "b", "c", "d", "e"].map((id) => ({ id, check: item() }))),
		);
		await until(() => harness.calls.length === 4);
		harness.clock.advance(1000);
		await new Promise((resolve) => setTimeout(resolve, 60));
		// Four items timed out but their calls still hold the batch's slots; "e" never starts.
		expect(harness.calls).toHaveLength(4);
		harness.clock.advance(4000);
		const { status, body } = await pending;
		expect([status, body["kind"], body["error"]]).toEqual([
			504,
			"no_decision",
			"deadline_exceeded",
		]);
		expect(harness.calls).toHaveLength(4);
	});

	test("a synchronous provider that overruns its deadline is discarded", async () => {
		const harness = setup();
		harness.answer = () => {
			harness.clock.advance(1000);
			return { observedAtMs: harness.clock.wall, assignments: [] };
		};
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([504, "deadline_exceeded"]);
	});

	test("a result that settles after the deadline passed is discarded, not evaluated", async () => {
		const harness = setup();
		harness.answer = (input) =>
			Promise.resolve().then(() => {
				harness.clock.advance(1000);
				return {
					kind: "complete" as const,
					bytes: p1(documentObject(input, { assignments: [] }, harness.clock)),
				};
			});
		const { status, body } = await send(harness, checkPath(), envelope());
		expect([status, body["error"]]).toEqual([504, "deadline_exceeded"]);
	});

	test("an item that overruns during Core evaluation in a batch is that item's deadline_exceeded", async () => {
		const harness = setup();
		harness.answer = () => {
			// The second wall reading after the provider is evaluatedAt, taken right after Core.
			harness.clock.atWallRead(2, () => {
				harness.clock.mono += 1000;
			});
			return {};
		};
		const { status, body } = await send(
			harness,
			batchPath(),
			batchEnvelope([{ id: "slow-core", check: item() }]),
		);
		expect(status).toBe(200);
		expect(body["results"]).toEqual([
			{ id: "slow-core", result: { kind: "no_decision", error: "deadline_exceeded" } },
		]);
	});
});

test("a failing final clock supersedes every admitted item", async () => {
	const events: import("@rolebook/core").DecisionEvent[] = [];
	const harness = setup({
		extraConfig: {
			decisionTelemetry: {
				sink: { append: (event: import("@rolebook/core").DecisionEvent) => events.push(event) },
			},
		},
		onDiagnostic: (e) => {
			if (e.category === "freshness_final") harness.clock.wall--;
		},
	});
	const now = harness.clock.wall;
	const late = deferred<AuthorityLoadResult>();
	harness.answer = (input) =>
		input.itemId === "old" ? { observedAtMs: now - 5000 } : late.promise;
	const pending = send(
		harness,
		batchPath(),
		batchEnvelope([
			{ id: "old", check: item() },
			{ id: "fresh", check: item() },
		]),
	);
	await until(() => harness.calls.length === 2);
	await sleep(5);
	harness.clock.wall = now + 1;
	late.resolve({
		kind: "complete",
		bytes: p1(
			documentObject(harness.calls[1] as Parameters<typeof documentObject>[0], {}, harness.clock),
		),
	});
	expect((await pending).body["error"]).toBe("clock_unavailable");
	await until(() => events.length === 2);
	expect(events.map((e) => e.code)).toEqual(["CLOCK_UNAVAILABLE", "CLOCK_UNAVAILABLE"]);
});
test("registry changes from the sink run after the response", async () => {
	let calls = 0;
	const harness = setup({
		extraConfig: {
			decisionTelemetry: {
				sink: {
					append: () => {
						calls++;
						harness.service.replaceRegistry(harness.registry());
					},
				},
			},
		},
	});
	const malformed = await harness.service.fetch(post(checkPath(), {}));
	expect(malformed.status).toBe(400);
	expect(harness.service.decisionTelemetryMetrics.preAdmissionRefusals).toBe(1);
	const response = await harness.service.fetch(post(checkPath(), envelope()));
	expect(calls).toBe(0);
	expect((await response.json()).code).toBe("ALLOWED");
	await until(() => calls === 1);
});
test("close drops queued telemetry before its scheduled drain", async () => {
	let calls = 0;
	const harness = setup({
		extraConfig: {
			decisionTelemetry: {
				sink: {
					append() {
						calls++;
					},
				},
			},
		},
	});
	expect((await harness.service.fetch(post(checkPath(), envelope()))).status).toBe(200);
	await harness.service.close();
	await Bun.sleep(10);
	expect(calls).toBe(0);
	expect(harness.service.decisionTelemetryMetrics.bufferDropped).toBe(1);
});

test("close aborts an active sink and drops the queue behind it", async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<undefined>();
	let calls = 0;
	const harness = setup({
		extraConfig: {
			decisionTelemetry: {
				maxInFlightSinks: 1,
				sink: {
					append(_event: unknown, { signal }: { signal: AbortSignal }) {
						calls++;
						started.resolve(signal);
						return release.promise;
					},
				},
			},
		},
	});
	await harness.service.fetch(post(checkPath(), envelope()));
	const signal = await started.promise;
	await harness.service.fetch(post(checkPath(), envelope()));
	await harness.service.close();
	expect(signal.aborted).toBe(true);
	release.resolve(undefined);
	await Bun.sleep(10);
	expect(calls).toBe(1);
	expect(harness.service.decisionTelemetryMetrics.bufferDropped).toBe(1);
});

test("timed-out sinks retain their permits and a full buffer drops newest", async () => {
	let calls = 0;
	const harness = setup({
		extraConfig: {
			decisionTelemetry: {
				bufferSize: 64,
				maxInFlightSinks: 1,
				timeoutMs: 1,
				sink: {
					append: () => {
						calls++;
						return new Promise(() => {});
					},
				},
			},
		},
	});
	for (let i = 0; i < 67; i++)
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	await until(() => harness.service.decisionTelemetryMetrics.sinkErrors === 1);
	expect(calls).toBe(1);
	expect(harness.service.decisionTelemetryMetrics.bufferDropped).toBeGreaterThan(0);
});
