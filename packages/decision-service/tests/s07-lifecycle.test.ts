import { afterEach, describe, expect, test } from "bun:test";
import type { AuthorityLoadResult } from "../src/index.js";
import {
	batchEnvelope,
	batchPath,
	checkPath,
	cleanup,
	deferred,
	documentObject,
	envelope,
	item,
	p1,
	post,
	send,
	setup,
	sleep,
	until,
	type Answer,
	type Deferred,
	type Harness,
} from "./helpers.js";

afterEach(cleanup);

/** Every provider call hangs on its own gate, ignoring abort, until the test releases it. */
function hangingProviders(harness: Harness): Deferred<AuthorityLoadResult>[] {
	const gates: Deferred<AuthorityLoadResult>[] = [];
	harness.answer = () => {
		const gate = deferred<AuthorityLoadResult>();
		gates.push(gate);
		return gate.promise;
	};
	return gates;
}

const FIVE = ["a", "b", "c", "d", "e"];
const batchOf = (ids: readonly string[]): unknown =>
	batchEnvelope(ids.map((id) => ({ id, check: item() })));

describe("S07 scheduling stops at a whole-request outcome", () => {
	test("a held call settling right after a global-deadline response starts no queued item", async () => {
		const harness = setup();
		const gates = hangingProviders(harness);
		const pending = harness.service.fetch(post(batchPath(), batchOf(FIVE))).then((response) => {
			// Same turn as the response, before any deferred abort notice could run.
			gates[0]?.resolve({ kind: "not_found" });
			return response;
		});
		await until(() => harness.calls.length === 4);
		harness.clock.advance(1000);
		await sleep(60);
		// The four items timed out but their calls still hold the batch's slots.
		expect(harness.calls).toHaveLength(4);
		harness.clock.advance(4000);
		const response = await pending;
		expect(response.status).toBe(504);
		await sleep(30);
		expect(harness.calls.map((call) => call.itemId)).toEqual(["a", "b", "c", "d"]);
		expect(harness.diagnostics.some((event) => event.category === "provider_admission")).toBe(
			false,
		);
		// The answered request still holds its process and scope permits for the three calls
		// that are genuinely running; releasing them frees the capacity.
		for (const gate of gates) gate.resolve({ kind: "not_found" });
		await sleep(5);
		harness.answer = () => ({});
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("a clock failure at an item's start stops scheduling: later items never load", async () => {
		const harness = setup();
		const gates = hangingProviders(harness);
		const pending = send(harness, batchPath(), batchOf([...FIVE, "f"]));
		await until(() => harness.calls.length === 4);
		await sleep(5);
		// One invalid reading only: the next monotonic reading is item "e"'s start, taken when "a"
		// releases its slot. Every later reading is valid, so "f" would start if "e"'s failure
		// did not stop scheduling before releasing its own slot.
		harness.clock.monoQueue = [Number.NaN];
		gates[0]?.resolve({ kind: "not_found" });
		const { status, body } = await pending;
		expect([status, body["error"]]).toEqual([503, "clock_unavailable"]);
		await sleep(30);
		expect(harness.calls.map((call) => call.itemId)).toEqual(["a", "b", "c", "d"]);
	});

	test("a whole-request refusal while processing a settled item stops scheduling at once", async () => {
		const harness = setup();
		const gates: Deferred<AuthorityLoadResult>[] = [];
		harness.answer = (input): Answer => {
			if (["e", "f"].includes(input.itemId as string)) return {};
			const gate = deferred<AuthorityLoadResult>();
			gates.push(gate);
			return gate.promise;
		};
		const pending = send(harness, batchPath(), batchOf([...FIVE, "f"]));
		await until(() => harness.calls.length === 4);
		await sleep(5);
		const bytes = p1(documentObject(harness.calls[0] as never, {}, harness.clock));
		// "a" settles: its slot starts "e" (which answers at once), then "a"'s freshness reading
		// sees the wall clock moved back and refuses the whole request. "e"'s settlement must not
		// start "f" before that refusal's rejection handler runs.
		harness.clock.wall -= 1;
		gates[0]?.resolve({ kind: "complete", bytes });
		const { status, body } = await pending;
		expect([status, body["error"]]).toEqual([503, "clock_unavailable"]);
		await sleep(30);
		expect(harness.calls.map((call) => call.itemId)).toEqual(["a", "b", "c", "d", "e"]);
	});

	test("an item never starts once the overall deadline has passed", async () => {
		const harness = setup();
		const gates = hangingProviders(harness);
		const pending = send(harness, batchPath(), batchOf(FIVE));
		await until(() => harness.calls.length === 4);
		await sleep(5);
		// Past the batch deadline, then a slot frees before any watchdog re-reads the clock.
		harness.clock.mono += 5000;
		gates[0]?.resolve({ kind: "not_found" });
		const { status, body } = await pending;
		expect([status, body["error"]]).toEqual([504, "deadline_exceeded"]);
		await sleep(30);
		expect(harness.calls).toHaveLength(4);
	});
});

describe("S07 watchdogs end with their race", () => {
	for (const [name, stop, expected] of [
		[
			"a client abort",
			(_harness: Harness, controller: AbortController) => controller.abort(),
			[504, "deadline_exceeded"],
		],
		[
			"close()",
			(harness: Harness) => {
				void harness.service.close();
			},
			[503, "service_busy"],
		],
	] as const)
		test(`${name} inside a watchdog's clock reading leaves no polling behind`, async () => {
			const harness = setup();
			const controller = new AbortController();
			const gate = deferred<AuthorityLoadResult>();
			harness.answer = () => {
				// The provider race's watchdog reads the clock right after this load returns.
				harness.clock.onNextMonoRead = () => stop(harness, controller);
				return gate.promise;
			};
			const { status, body } = await send(harness, checkPath(), envelope(), {
				signal: controller.signal,
			});
			expect([status, body["error"]]).toEqual([...expected]);
			gate.resolve({ kind: "not_found" });
			await sleep(10);
			// The clock is frozen below every deadline; a re-armed watchdog would keep reading it.
			const reads = harness.clock.monoReads;
			await sleep(100);
			expect(harness.clock.monoReads).toBe(reads);
		});
});

describe("S07 close() is published before any abort listener runs", () => {
	test("a reentrant close() returns the same promise; a reentrant fetch is refused unverified", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		let inner: Promise<void> | undefined;
		let innerFetch: Promise<Response> | undefined;
		harness.answer = (input) => {
			input.signal.addEventListener("abort", () => {
				inner = harness.service.close();
				innerFetch = harness.service.fetch(post(checkPath(), envelope()));
			});
			return gate.promise;
		};
		const pending = send(harness, checkPath(), envelope());
		await until(() => harness.calls.length === 1);
		const verified = harness.verifier.calls.length;
		let closed = false;
		const outer = harness.service.close();
		void outer.then(() => {
			closed = true;
		});
		expect(inner).toBe(outer);
		const refused = await (innerFetch as Promise<Response>);
		expect(refused.status).toBe(503);
		expect(((await refused.json()) as Record<string, unknown>)["error"]).toBe("service_busy");
		expect(harness.verifier.calls).toHaveLength(verified);
		expect((await pending).status).toBe(503);
		await sleep(20);
		// Still waiting for the provider call that genuinely started.
		expect(closed).toBe(false);
		gate.resolve({ kind: "not_found" });
		await outer;
		expect(closed).toBe(true);
		expect(harness.service.close()).toBe(outer);
	});
});

describe("S07 a malformed Request-like input never leaks capacity", () => {
	const variants: [string, (request: Request) => void, number][] = [
		[
			"a throwing signal getter",
			(request) => {
				Object.defineProperty(request, "signal", {
					get() {
						throw new Error("no signal");
					},
				});
			},
			500,
		],
		[
			"an absent signal",
			(request) => Object.defineProperty(request, "signal", { value: undefined }),
			500,
		],
		[
			"a throwing addEventListener",
			(request) =>
				Object.defineProperty(request, "signal", {
					value: {
						aborted: false,
						addEventListener() {
							throw new Error("listener");
						},
						removeEventListener() {},
					},
				}),
			500,
		],
		[
			"a throwing removeEventListener",
			(request) =>
				Object.defineProperty(request, "signal", {
					value: {
						aborted: false,
						addEventListener() {},
						removeEventListener() {
							throw new Error("listener");
						},
					},
				}),
			200,
		],
	];
	for (const [name, corrupt, status] of variants)
		test(`${name}: more calls than the process cap, then a healthy request and a settled close`, async () => {
			const harness = setup();
			for (let index = 0; index < 40; index++) {
				const request = post(checkPath(), envelope());
				corrupt(request);
				expect((await harness.service.fetch(request)).status).toBe(status);
			}
			expect((await send(harness, checkPath(), envelope())).status).toBe(200);
			await harness.service.close();
		});
});
