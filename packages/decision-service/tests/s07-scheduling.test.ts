import { afterEach, describe, expect, test } from "bun:test";
import type { AuthorityLoadResult, CredentialIdentity } from "../src/index.js";
import {
	ALICE_TOKEN,
	assignment,
	batchEnvelope,
	batchPath,
	checkPath,
	cleanup,
	deferred,
	documentObject,
	envelope,
	fakeVerifier,
	GLOBEX_TOKEN,
	IDENTITIES,
	item,
	p1,
	post,
	send,
	setup,
	sleep,
	until,
	chunkStream,
	encoder,
	type Deferred,
} from "./helpers.js";

afterEach(cleanup);

describe("S07 provider failures, hangs and late results", () => {
	test("a hanging provider that ignores abort times out; its late result is discarded", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = () => gate.promise;
		const pending = send(harness, checkPath(), envelope());
		await until(() => harness.calls.length === 1);
		const input = harness.calls[0];
		expect(input?.deadlineMonotonicMs).toBe(harness.clock.mono + 1000);
		harness.clock.advance(1000);
		const { status, body } = await pending;
		expect([status, body["error"]]).toEqual([504, "deadline_exceeded"]);
		expect(input?.signal.aborted).toBe(true);
		gate.resolve({ kind: "not_found" });
		await sleep(5);
		// The service is still healthy and the late value changed nothing.
		harness.answer = () => ({});
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("abandoned provider calls keep their scope permits until they settle", async () => {
		const harness = setup();
		const gates: Deferred<AuthorityLoadResult>[] = [];
		harness.answer = () => {
			const gate = deferred<AuthorityLoadResult>();
			gates.push(gate);
			return gate.promise;
		};
		const pending = Array.from({ length: 8 }, () => send(harness, checkPath(), envelope()));
		await until(() => harness.calls.length === 8);
		harness.clock.advance(1000);
		for (const result of await Promise.all(pending)) expect(result.status).toBe(504);
		// The responses are out, but the eight uncooperative calls still occupy the scope.
		const busy = await send(harness, checkPath(), envelope());
		expect([busy.status, busy.body["error"]]).toEqual([429, "scope_busy"]);
		expect(harness.calls).toHaveLength(8);
		// Another scope is isolated from the saturation.
		harness.answer = () => ({});
		expect(
			(await send(harness, checkPath("globex"), envelope(), { token: GLOBEX_TOKEN })).status,
		).toBe(200);
		for (const gate of gates) gate.resolve({ kind: "unavailable" });
		await sleep(5);
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("ROLEBOOK-101: callers still in verify() hold no instance permit; abandoned verifications fail closed at 64", async () => {
		const hangs: Deferred<CredentialIdentity | null>[] = [];
		const base = fakeVerifier();
		const verifier = {
			calls: base.calls,
			verify: (input: { authorization: string | undefined }) => {
				if (input.authorization !== "Bearer hang") return base.verify(input as never);
				const gate = deferred<CredentialIdentity | null>();
				hangs.push(gate);
				return gate.promise;
			},
		};
		const harness = setup({ verifier: verifier as never });
		// 32 slow verifications, the whole request capacity of the instance under the old order:
		// an authenticated request is still admitted, because none of them holds a request permit.
		const first = Array.from({ length: 32 }, () =>
			harness.service.fetch(post(checkPath(), envelope(), { token: "Bearer hang" })),
		);
		await until(() => hangs.length === 32);
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
		// The verification budget is its own and bounded: at 64 in flight the instance refuses.
		const second = Array.from({ length: 32 }, () =>
			harness.service.fetch(post(checkPath(), envelope(), { token: "Bearer hang" })),
		);
		await until(() => hangs.length === 64);
		const refused = await send(harness, checkPath(), envelope());
		expect([refused.status, refused.body["error"]]).toEqual([503, "service_busy"]);
		expect(hangs).toHaveLength(64);
		harness.clock.advance(500);
		for (const response of await Promise.all([...first, ...second]))
			expect(response.status).toBe(504);
		// Still held: the abandoned callbacks have not settled.
		expect((await send(harness, checkPath(), envelope())).status).toBe(503);
		for (const gate of hangs) gate.resolve({ ...(IDENTITIES[ALICE_TOKEN] as CredentialIdentity) });
		await sleep(5);
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("ROLEBOOK-101: a refused or failing verify() releases its verification slot and never took a request permit", async () => {
		const base = fakeVerifier();
		const verifier = {
			calls: base.calls,
			verify: (input: { authorization: string | undefined }) => {
				if (input.authorization === "Bearer fail") return Promise.reject(new Error("down"));
				if (input.authorization === "Bearer nobody") return Promise.resolve(null);
				return base.verify(input as never);
			},
		};
		const harness = setup({ verifier: verifier as never });
		for (let index = 0; index < 80; index++) {
			const failed = await send(harness, checkPath(), envelope(), { token: "Bearer fail" });
			expect([failed.status, failed.body["error"]]).toEqual([503, "authentication_unavailable"]);
			const nobody = await send(harness, checkPath(), envelope(), { token: "Bearer nobody" });
			expect([nobody.status, nobody.body["error"]]).toEqual([401, "unauthenticated"]);
		}
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
	});

	test("a provider call that cannot take a scope permit at its turn is scope_busy, not a fallback", async () => {
		const harness = setup();
		const gates: Deferred<AuthorityLoadResult>[] = [];
		harness.answer = () => {
			const gate = deferred<AuthorityLoadResult>();
			gates.push(gate);
			return gate.promise;
		};
		const four = (prefix: string): unknown =>
			batchEnvelope(
				Array.from({ length: 4 }, (_, index) => ({ id: `${prefix}${index}`, check: item() })),
			);
		const first = send(harness, batchPath(), four("a"));
		const second = send(harness, batchPath(), four("b"));
		await until(() => harness.calls.length === 8);
		const third = await send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "c0", check: item() },
				{ id: "c1", check: item() },
			]),
		);
		expect(third.status).toBe(200);
		expect(third.body["results"]).toEqual([
			{ id: "c0", result: { kind: "no_decision", error: "scope_busy" } },
			{ id: "c1", result: { kind: "no_decision", error: "scope_busy" } },
		]);
		const single = await send(harness, checkPath(), envelope());
		expect([single.status, single.body["error"]]).toEqual([429, "scope_busy"]);
		expect(harness.calls).toHaveLength(8);
		for (const gate of gates) gate.resolve({ kind: "not_found" });
		for (const done of await Promise.all([first, second])) expect(done.status).toBe(200);
	});
});

describe("S07 batch ordering and concurrency", () => {
	test("results keep input order despite out-of-order completion", async () => {
		const harness = setup();
		const gates = new Map<string, Deferred<AuthorityLoadResult>>();
		harness.answer = (input) => {
			const gate = deferred<AuthorityLoadResult>();
			gates.set(input.itemId as string, gate);
			return gate.promise;
		};
		const pending = send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "first", check: item() },
				{ id: "second", check: item() },
				{ id: "third", check: item({ action: "delete" }) },
			]),
		);
		await until(() => gates.size === 3);
		gates.get("third")?.resolve({ kind: "unavailable" });
		await sleep(2);
		gates.get("second")?.resolve({ kind: "not_found" });
		await sleep(2);
		const firstInput = harness.calls.find((call) => call.itemId === "first");
		gates.get("first")?.resolve({
			kind: "complete",
			bytes: p1(documentObject(firstInput as never, {}, harness.clock)),
		});
		const { status, body } = await pending;
		expect(status).toBe(200);
		const results = body["results"] as { id: string; result: Record<string, unknown> }[];
		expect(results.map((entry) => entry.id)).toEqual(["first", "second", "third"]);
		expect(results[0]?.result["code"]).toBe("ALLOWED");
		expect(results[1]?.result).toEqual({
			kind: "no_decision",
			error: "subject_or_resource_unavailable",
		});
		expect(results[2]?.result).toEqual({ kind: "no_decision", error: "authority_unavailable" });
		expect(harness.calls.map((call) => call.itemId)).toEqual(["first", "second", "third"]);
	});

	test("at most four provider calls of one batch run at once, started in input order", async () => {
		const harness = setup();
		const gates: Deferred<AuthorityLoadResult>[] = [];
		harness.answer = () => {
			const gate = deferred<AuthorityLoadResult>();
			gates.push(gate);
			return gate.promise;
		};
		const ids = ["a", "b", "c", "d", "e", "f"];
		const pending = send(
			harness,
			batchPath(),
			batchEnvelope(ids.map((id) => ({ id, check: item() }))),
		);
		await until(() => harness.calls.length === 4);
		await sleep(30);
		expect(harness.calls).toHaveLength(4);
		gates[1]?.resolve({ kind: "not_found" });
		await until(() => harness.calls.length === 5);
		for (const gate of gates) gate.resolve({ kind: "not_found" });
		await until(() => harness.calls.length === 6);
		gates[5]?.resolve({ kind: "not_found" });
		const { body } = await pending;
		expect(harness.calls.map((call) => call.itemId)).toEqual(ids);
		expect((body["results"] as { id: string }[]).map((entry) => entry.id)).toEqual(ids);
	});

	test("a per-item timeout leaves the other completed results in place", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = (input) =>
			input.itemId === "slow"
				? gate.promise
				: { assignments: [assignment(input.subject, "workspace_editor")] };
		const pending = send(
			harness,
			batchPath(),
			batchEnvelope([
				{ id: "slow", check: item() },
				{ id: "fast", check: item() },
			]),
		);
		await until(() => harness.calls.length === 2);
		await sleep(5);
		harness.clock.advance(1000);
		const { status, body } = await pending;
		expect(status).toBe(200);
		const results = body["results"] as { id: string; result: Record<string, unknown> }[];
		expect(results[0]).toEqual({
			id: "slow",
			result: { kind: "no_decision", error: "deadline_exceeded" },
		});
		expect(results[1]?.result["code"]).toBe("ALLOWED");
		expect(harness.calls[0]?.signal.aborted).toBe(true);
	});
});

describe("S07 cancellation and close", () => {
	test("a client disconnect aborts work and never permits a later success", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = () => gate.promise;
		const controller = new AbortController();
		const pending = harness.service.fetch(
			post(checkPath(), envelope(), { signal: controller.signal }),
		);
		await until(() => harness.calls.length === 1);
		controller.abort();
		const response = await pending;
		expect(response.status).toBe(504);
		expect(harness.calls[0]?.signal.aborted).toBe(true);
		gate.resolve({
			kind: "complete",
			bytes: p1(documentObject(harness.calls[0] as never, {}, harness.clock)),
		});
		expect((await response.json()) as unknown).toMatchObject({ error: "deadline_exceeded" });
	});

	test("a disconnect during evaluation discards a result Core already produced", async () => {
		const harness = setup();
		const controller = new AbortController();
		harness.answer = () => {
			// The second wall reading after the provider is evaluatedAt, right after Core returned.
			harness.clock.atWallRead(2, () => controller.abort());
			return {};
		};
		const response = await harness.service.fetch(
			post(checkPath(), envelope(), { signal: controller.signal }),
		);
		expect(response.status).toBe(504);
		expect(((await response.json()) as Record<string, unknown>)["kind"]).toBe("no_decision");
	});

	test("an already aborted request is refused at admission without calling the verifier", async () => {
		const harness = setup();
		const controller = new AbortController();
		controller.abort();
		const response = await harness.service.fetch(
			post(checkPath(), envelope(), { signal: controller.signal }),
		);
		expect(response.status).toBe(504);
		expect(harness.verifier.calls).toHaveLength(0);
	});

	test("close aborts active work, refuses new calls and waits for started callbacks", async () => {
		const harness = setup();
		const gate = deferred<AuthorityLoadResult>();
		harness.answer = () => gate.promise;
		const pending = send(harness, checkPath(), envelope());
		await until(() => harness.calls.length === 1);
		let closed = false;
		const closing = harness.service.close().then(() => {
			closed = true;
		});
		const { status, body } = await pending;
		expect([status, body["error"]]).toEqual([503, "service_busy"]);
		expect(harness.calls[0]?.signal.aborted).toBe(true);
		const after = await send(harness, checkPath(), envelope());
		expect([after.status, after.body["error"]]).toEqual([503, "service_busy"]);
		expect(() => harness.service.replaceRegistry(harness.registry())).toThrow(/closed/);
		await sleep(20);
		expect(closed).toBe(false);
		gate.resolve({ kind: "not_found" });
		await closing;
		expect(closed).toBe(true);
		expect(harness.service.close()).toBe(harness.service.close());
	});

	test("close with no active work resolves immediately", async () => {
		const harness = setup();
		await harness.service.close();
		expect((await send(harness, checkPath(), envelope())).status).toBe(503);
	});
});

describe("S07 slow bodies stay inside their own scope", () => {
	test("one scope stalling its bodies cannot take the instance from another scope", async () => {
		const harness = setup();
		// 32 authenticated acme requests whose bodies never finish: the whole instance capacity.
		const held: Promise<Response>[] = [];
		for (let index = 0; index < 32; index += 1)
			held.push(
				harness.service.fetch(
					post(checkPath("acme"), chunkStream([encoder.encode("{")], { hang: true }), {
						token: ALICE_TOKEN,
					}),
				),
			);
		await sleep(20);
		// Only acme's own 8 permits are held; the rest were refused at scope admission.
		const other = await send(harness, checkPath("globex"), envelope(), { token: GLOBEX_TOKEN });
		expect(other.status).toBe(200);
		expect(other.body.kind).toBe("decision");
		harness.clock.advance(2001);
		const ended: Record<string, number> = {};
		for (const response of await Promise.all(held)) {
			const body = JSON.parse(await response.text()) as { error?: string };
			const key = `${response.status}:${body.error}`;
			ended[key] = (ended[key] ?? 0) + 1;
		}
		expect(ended).toEqual({ "429:scope_busy": 24, "504:deadline_exceeded": 8 });
	});
});
