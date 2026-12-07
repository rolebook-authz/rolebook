import { describe, expect, test } from "bun:test";
import { createScopeController, type ScopeState } from "../src/client/controller.js";
import { channelBus, environment, fakeActions, flush, ready, SCOPE_A, SCOPE_B } from "./fakes.js";

function record(controller: ReturnType<typeof createScopeController>) {
	const states: ScopeState[] = [];
	controller.subscribe(() => states.push(controller.getSnapshot()));
	return states;
}

describe("scope controller", () => {
	test("the constructor is inert; start publishes verifying synchronously before the read", async () => {
		const fake = fakeActions();
		const { env, window, document } = environment();
		const controller = createScopeController({ rolebook: fake.actions, env });
		expect(controller.getSnapshot()).toEqual({ status: "inert" });
		expect(window.count() + document.count()).toBe(0);
		expect(fake.registered.size).toBe(0);
		let statusWhenRead: string | undefined;
		const original = fake.actions.fetchScope;
		fake.actions.fetchScope = (signal) => {
			statusWhenRead = controller.getSnapshot().status;
			return original(signal);
		};
		controller.start();
		expect(statusWhenRead).toBe("verifying");
		expect(fake.registered.size).toBe(1);
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		const state = controller.getSnapshot();
		expect(state.status).toBe("ready");
		if (state.status === "ready") expect(state.server).toEqual(SCOPE_A);
		controller.stop();
	});

	test("(b) focus and becoming visible re-read; hidden does not", async () => {
		const fake = fakeActions();
		const { env, window, document } = environment();
		const controller = createScopeController({ rolebook: fake.actions, env });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		window.dispatch("focus");
		expect(controller.getSnapshot().status).toBe("verifying");
		expect(fake.reads.length).toBe(2);
		fake.reads[1]?.answer.resolve(ready(SCOPE_B));
		await flush();
		expect((controller.getSnapshot() as { server: unknown }).server).toEqual(SCOPE_B);
		document.visibilityState = "hidden";
		document.dispatch("visibilitychange");
		expect(fake.reads.length).toBe(2);
		document.visibilityState = "visible";
		document.dispatch("visibilitychange");
		expect(controller.getSnapshot().status).toBe("verifying");
		expect(fake.reads.length).toBe(3);
		controller.stop();
	});

	test("(j) an unchanged scope keeps the same client object; a changed scope gets a new one", async () => {
		const fake = fakeActions();
		const { env, window } = environment();
		const controller = createScopeController({ rolebook: fake.actions, env });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		const first = controller.getSnapshot() as { client: unknown };
		window.dispatch("focus");
		fake.reads[1]?.answer.resolve(ready(SCOPE_A));
		await flush();
		expect((controller.getSnapshot() as { client: unknown }).client).toBe(first.client);
		expect(fake.clients.length).toBe(1);
		window.dispatch("focus");
		fake.reads[2]?.answer.resolve(ready(SCOPE_B));
		await flush();
		expect((controller.getSnapshot() as { client: unknown }).client).not.toBe(first.client);
		expect(fake.clients.length).toBe(2);
		controller.stop();
	});

	test("(a) a scope change seen by one tab is posted; the other tab re-reads; unchanged posts nothing", async () => {
		const bus = channelBus();
		const one = fakeActions();
		const two = fakeActions();
		const tabOne = environment(bus);
		const tabTwo = environment(bus);
		const c1 = createScopeController({ rolebook: one.actions, env: tabOne.env });
		const c2 = createScopeController({ rolebook: two.actions, env: tabTwo.env });
		c1.start();
		c2.start();
		one.reads[0]?.answer.resolve(ready(SCOPE_A));
		two.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		const states = record(c2);
		// Tab one switches organization through its own auth client.
		c1.localChange();
		one.reads[1]?.answer.resolve(ready(SCOPE_B));
		await flush();
		expect(states[0]?.status).toBe("verifying");
		expect(two.reads.length).toBe(2);
		two.reads[1]?.answer.resolve(ready(SCOPE_B));
		await flush();
		// Tab two saw its own change, posts back; tab one reads again, finds it unchanged, posts nothing.
		expect(one.reads.length).toBe(3);
		one.reads[2]?.answer.resolve(ready(SCOPE_B));
		await flush();
		expect(two.reads.length).toBe(2);
		c1.stop();
		c2.stop();
		expect(bus.open.size).toBe(0);
	});

	test("malformed channel messages are ignored", async () => {
		const bus = channelBus();
		const fake = fakeActions();
		const tab = environment(bus);
		const controller = createScopeController({ rolebook: fake.actions, env: tab.env });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		const sender = new bus.BroadcastChannel("rolebook.scope.v1");
		for (const data of [
			{ v: 1, type: "scope-changed", tenant: "x" },
			{ v: 2, type: "scope-changed" },
			"scope-changed",
			null,
		])
			sender.postMessage(data);
		await flush();
		expect(fake.reads.length).toBe(1);
		sender.postMessage({ v: 1, type: "scope-changed" });
		await flush();
		expect(fake.reads.length).toBe(2);
		sender.close();
		controller.stop();
	});

	test("(d, e) signed out and no active organization are terminal: no automatic retry; a trigger reads again", async () => {
		const fake = fakeActions();
		const { env, window } = environment();
		const controller = createScopeController({ rolebook: fake.actions, env });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		controller.localChange();
		fake.reads[1]?.answer.resolve({ kind: "signed_out" });
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "signed_out" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(fake.reads.length).toBe(2);
		window.dispatch("focus");
		fake.reads[2]?.answer.resolve({ kind: "no_active_organization" });
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "no_active_organization" });
		controller.stop();
	});

	test("(f) a failed read is unavailable, never restores the previous scope, and retry recovers", async () => {
		const fake = fakeActions();
		const { env } = environment();
		const controller = createScopeController({ rolebook: fake.actions, env, timeoutMs: 20 });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		controller.localChange();
		fake.reads[1]?.answer.resolve({ kind: "unavailable", code: "INTERNAL" });
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "unavailable", code: "INTERNAL" });
		controller.retry();
		fake.reads[2]?.answer.reject(new Error("network"));
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		controller.retry();
		// The timeout aborts the read's signal; the action answers unavailable as fetchScope does.
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(fake.reads[3]?.signal?.aborted).toBe(true);
		fake.reads[3]?.answer.resolve({ kind: "unavailable", code: "NETWORK" });
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		controller.retry();
		fake.reads[4]?.answer.resolve(ready(SCOPE_A));
		await flush();
		expect(controller.getSnapshot().status).toBe("ready");
		controller.stop();
	});

	test("(g) a stale epoch's answer is discarded and its read aborted; stop() prevents any later change", async () => {
		const fake = fakeActions();
		const { env, window } = environment();
		const controller = createScopeController({ rolebook: fake.actions, env });
		controller.start();
		window.dispatch("focus");
		expect(fake.reads[0]?.signal?.aborted).toBe(true);
		fake.reads[1]?.answer.resolve(ready(SCOPE_B));
		await flush();
		fake.reads[0]?.answer.resolve(ready(SCOPE_A));
		await flush();
		expect((controller.getSnapshot() as { server: unknown }).server).toEqual(SCOPE_B);
		window.dispatch("focus");
		const states = record(controller);
		controller.stop();
		expect(fake.reads[2]?.signal?.aborted).toBe(true);
		fake.reads[2]?.answer.resolve(ready(SCOPE_A));
		await flush();
		expect(states).toEqual([]);
		window.dispatch("focus");
		controller.localChange();
		expect(fake.reads.length).toBe(3);
	});

	test("(h) stop removes every listener, closes the channel and unregisters", () => {
		const bus = channelBus();
		const fake = fakeActions();
		const { env, window, document } = environment(bus);
		const controller = createScopeController({ rolebook: fake.actions, env });
		controller.start();
		expect(window.count()).toBe(1);
		expect(document.count()).toBe(1);
		expect(bus.open.size).toBe(1);
		expect(fake.registered.size).toBe(1);
		controller.stop();
		controller.stop();
		expect(window.count() + document.count()).toBe(0);
		expect(bus.open.size).toBe(0);
		expect(fake.registered.size).toBe(0);
	});
});
