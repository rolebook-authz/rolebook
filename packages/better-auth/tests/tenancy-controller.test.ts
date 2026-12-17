/**
 * Track 2B controller contracts: every invalidation enters `verifying` synchronously, advances the
 * epoch and aborts the read in flight; local and remote invalidations are separated so a cross-tab
 * exchange always ends; Sharing clients are reused only for the same scope, resolved base URL and
 * auth client; terminal states recover through a trigger. The frozen § 5 discovery answers are
 * inline (the shared wire fixture module has not landed).
 */
import { describe, expect, test } from "bun:test";
import {
	createScopeController,
	SCOPE_CHANGED_MESSAGE,
	type ScopeController,
	type ScopeState,
} from "../src/client/controller.js";
import { extendActions } from "../src/client/tenancy-client.js";
import type { ScopeRead, ServerScope } from "../src/client/transport.js";
import { channelBus, environment, fakeActions, flush } from "./fakes.js";

/** § 5 discovery answers as `fetchScope` classifies them. */
const BOUND_A: ServerScope = Object.freeze({
	actor: "user_7f",
	tenant: "workspace_19",
	policy: "bound:v1:Zm9vYmFy.3",
});
const BOUND_B: ServerScope = Object.freeze({ ...BOUND_A, tenant: "workspace_20" });
/** A stable-ID rebind changes only the opaque policy label; the view must still change. */
const BOUND_A_REBOUND: ServerScope = Object.freeze({ ...BOUND_A, policy: "bound:v1:Zm9vYmFy.4" });
const BASE_ONE = "https://app.example.test/api/auth/rolebook";
const BASE_TWO = "https://auth.example.test/api/auth/rolebook";

function ready(scope: ServerScope, sharingBase = BASE_ONE): ScopeRead {
	return { kind: "ready", scope, sharingBase };
}
const NO_ACTIVE: ScopeRead = { kind: "no_active_organization" };
const SIGNED_OUT: ScopeRead = { kind: "signed_out" };

function statuses(controller: ScopeController): string[] {
	const seen: string[] = [];
	controller.subscribe(() => {
		const state = controller.getSnapshot();
		seen.push(state.status === "ready" ? `ready:${state.server.tenant}` : state.status);
	});
	return seen;
}

function epochOf(state: ScopeState): number | undefined {
	return state.status === "verifying" || state.status === "ready" ? state.epoch : undefined;
}

/** A bus that records every posted message, per sender. */
function recordingBus() {
	const bus = channelBus();
	const posts: { sender: string; data: unknown }[] = [];
	const Base = bus.BroadcastChannel;
	let next = 0;
	class Recording extends Base {
		readonly label = `channel-${++next}`;
		override postMessage(data: unknown) {
			posts.push({ sender: this.label, data });
			super.postMessage(data);
		}
	}
	return { ...bus, BroadcastChannel: Recording, posts };
}

function tab(bus: ReturnType<typeof recordingBus>) {
	const page = environment();
	const fake = fakeActions();
	const env = { ...page.env, BroadcastChannel: bus.BroadcastChannel as never };
	const controller = createScopeController({ rolebook: fake.actions, env });
	return { ...page, fake, controller };
}

/** Answer every pending read of `fake` with `answer` until it is quiet. */
async function answerAll(
	tabs: readonly ReturnType<typeof tab>[],
	answer: (index: number) => ScopeRead,
	rounds = 20,
): Promise<void> {
	const answered = tabs.map(() => new Set<number>());
	for (let round = 0; round < rounds; round += 1) {
		let any = false;
		tabs.forEach((page, index) => {
			page.fake.reads.forEach((read, position) => {
				if (answered[index]?.has(position)) return;
				answered[index]?.add(position);
				any = true;
				read.answer.resolve(answer(index));
			});
		});
		await flush();
		if (!any) return;
	}
	throw new Error("the tabs never went quiet");
}

describe("every invalidation is synchronous, epoch-advancing and aborting", () => {
	test("start, focus, visibility, a channel message, localChange, retry and refreshScope each verify at once", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		const extended = extendActions(page.fake.actions, page.fake.registered);
		page.controller.start();
		expect(page.controller.getSnapshot().status).toBe("verifying");
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		const sender = new bus.BroadcastChannel("rolebook.scope.v1");
		const triggers: [string, () => void][] = [
			["focus", () => page.window.dispatch("focus")],
			["visibility", () => page.document.dispatch("visibilitychange")],
			["channel", () => sender.postMessage(SCOPE_CHANGED_MESSAGE)],
			["localChange", () => page.controller.localChange()],
			["retry", () => page.controller.retry()],
			["refreshScope", () => extended.refreshScope()],
		];
		let lastEpoch = epochOf(page.controller.getSnapshot()) as number;
		for (const [label, fire] of triggers) {
			const before = page.fake.reads.length;
			const inflight = page.fake.reads.at(-1);
			fire();
			if (label === "channel") await Promise.resolve();
			const state = page.controller.getSnapshot();
			expect({ label, status: state.status }).toEqual({ label, status: "verifying" });
			expect(epochOf(state)).toBeGreaterThan(lastEpoch);
			lastEpoch = epochOf(state) as number;
			expect(page.fake.reads.length).toBe(before + 1);
			// The previous read (settled or not) never outlives a newer trigger.
			if (inflight?.signal && before > 1) expect(inflight.signal.aborted).toBe(true);
			if (state.status === "verifying") expect(state.previous?.server).toEqual(BOUND_A);
		}
		sender.close();
		page.controller.stop();
	});

	test("duplicate triggers: only the newest read can settle; late answers from older epochs are discarded", async () => {
		const page = tab(recordingBus());
		page.controller.start();
		page.controller.localChange();
		page.window.dispatch("focus");
		page.controller.retry();
		expect(page.fake.reads.length).toBe(4);
		for (const read of page.fake.reads.slice(0, 3)) expect(read.signal?.aborted).toBe(true);
		const seen = statuses(page.controller);
		page.fake.reads[3]?.answer.resolve(ready(BOUND_B));
		await flush();
		for (const read of page.fake.reads.slice(0, 3)) read.answer.resolve(ready(BOUND_A));
		await flush();
		expect(seen).toEqual(["ready:workspace_20"]);
		page.controller.stop();
	});

	test("a policy-only change (stable-ID rebind) is a new scope with a new client", async () => {
		const page = tab(recordingBus());
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		const first = page.controller.getSnapshot();
		page.window.dispatch("focus");
		page.fake.reads[1]?.answer.resolve(ready(BOUND_A_REBOUND));
		await flush();
		const second = page.controller.getSnapshot();
		expect(second.status === "ready" && second.server.policy).toBe(BOUND_A_REBOUND.policy);
		expect(
			first.status === "ready" && second.status === "ready" && first.client !== second.client,
		).toBe(true);
		page.controller.stop();
	});
});

describe("local and remote invalidations are separated", () => {
	test("refreshScope on one tab posts once; the other re-reads, announces its own change once, and the exchange ends", async () => {
		const bus = recordingBus();
		const one = tab(bus);
		const two = tab(bus);
		const extended = extendActions(one.fake.actions, one.fake.registered);
		one.controller.start();
		two.controller.start();
		await answerAll([one, two], () => ready(BOUND_A));
		expect(bus.posts).toEqual([]);
		// The server already switched both tabs' session; only tab one was told.
		extended.refreshScope();
		await answerAll([one, two], () => ready(BOUND_B));
		// Tab one announces its local change. Tab two never forwards the message it received: its
		// read replaced the ready scope it was showing, and it announces that change of its own
		// (the frozen organization behaviour). Tab one re-reads, finds nothing new, posts nothing.
		expect(bus.posts.map((post) => post.sender)).toEqual(["channel-1", "channel-2"]);
		for (const post of bus.posts) expect(post.data).toEqual(SCOPE_CHANGED_MESSAGE);
		expect(one.fake.reads.length).toBe(3);
		expect(two.fake.reads.length).toBe(2);
		const state = two.controller.getSnapshot();
		expect(state.status === "ready" && state.server.tenant).toBe(BOUND_B.tenant);
		one.controller.stop();
		two.controller.stop();
	});

	test("a received message is never forwarded: an unchanged remote read posts nothing, whatever the tab count", async () => {
		const bus = recordingBus();
		const tabs = [tab(bus), tab(bus), tab(bus), tab(bus)];
		for (const page of tabs) page.controller.start();
		await answerAll(tabs, () => ready(BOUND_A));
		const sender = new bus.BroadcastChannel("rolebook.scope.v1");
		sender.postMessage(SCOPE_CHANGED_MESSAGE);
		await flush();
		await answerAll(tabs, () => ready(BOUND_A));
		expect(bus.posts.length).toBe(1);
		for (const page of tabs) expect(page.fake.reads.length).toBe(2);
		sender.close();
		for (const page of tabs) page.controller.stop();
	});

	test("a cross-tab change converges: every tab posts at most once and the exchange ends", async () => {
		const bus = recordingBus();
		const tabs = [tab(bus), tab(bus), tab(bus)];
		for (const page of tabs) page.controller.start();
		await answerAll(tabs, () => ready(BOUND_A));
		tabs[0]?.controller.localChange();
		await answerAll(tabs, () => ready(BOUND_B));
		const perSender = new Map<string, number>();
		for (const post of bus.posts) perSender.set(post.sender, (perSender.get(post.sender) ?? 0) + 1);
		for (const count of perSender.values()) expect(count).toBe(1);
		expect(bus.posts.length).toBeLessThanOrEqual(tabs.length);
		const reads = tabs.map((page) => page.fake.reads.length);
		await flush();
		await flush();
		expect(tabs.map((page) => page.fake.reads.length)).toEqual(reads);
		for (const page of tabs) page.controller.stop();
	});

	test("coalesced local triggers announce once, even when a remote message interleaves", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		const sender = new bus.BroadcastChannel("rolebook.scope.v1");
		page.controller.localChange();
		page.controller.localChange();
		sender.postMessage(SCOPE_CHANGED_MESSAGE);
		await flush();
		page.controller.localChange();
		const pending = page.fake.reads.at(-1);
		pending?.answer.resolve(ready(BOUND_A));
		await flush();
		// The page's own channel is channel-1 (opened by start); channel-2 is the other tab.
		expect(page.fake.reads.length).toBe(5);
		expect(bus.posts.filter((post) => post.sender === "channel-1").length).toBe(1);
		// A later focus with an unchanged answer posts nothing more.
		page.window.dispatch("focus");
		page.fake.reads.at(-1)?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(bus.posts.filter((post) => post.sender === "channel-1").length).toBe(1);
		sender.close();
		page.controller.stop();
	});

	test("stopping drops a pending announcement; a stopped controller never posts", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		page.controller.localChange();
		page.controller.stop();
		page.fake.reads[1]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(bus.posts).toEqual([]);
		// Restarted, an unchanged answer has nothing to announce: the old local change is gone.
		page.controller.start();
		page.fake.reads[2]?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(bus.posts).toEqual([]);
		page.controller.stop();
	});

	test("a local change that fails to build a client still announces, once", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.fake.actions.sharingClientFor = () => {
			throw new Error("no client");
		};
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(page.controller.getSnapshot()).toEqual({
			status: "unavailable",
			code: "CLIENT_UNAVAILABLE",
		});
		expect(bus.posts).toEqual([]);
		page.controller.localChange();
		page.fake.reads[1]?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(bus.posts.length).toBe(1);
		page.controller.stop();
	});
});

describe("failure isolation", () => {
	test("a synchronously throwing scope read is unavailable, and a local change still announces once", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		page.fake.actions.fetchScope = () => {
			throw new Error("transport exploded");
		};
		page.controller.localChange();
		await flush();
		expect(page.controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		expect(bus.posts.length).toBe(1);
		page.controller.stop();
	});

	test("a BroadcastChannel that cannot be opened leaves focus, visibility and local changes working", async () => {
		const fake = fakeActions();
		const page = environment();
		const env = {
			...page.env,
			BroadcastChannel: function blocked() {
				throw new Error("blocked");
			} as never,
		};
		const controller = createScopeController({ rolebook: fake.actions, env });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		controller.localChange();
		fake.reads[1]?.answer.resolve(ready(BOUND_B));
		await flush();
		const state = controller.getSnapshot();
		expect(state.status === "ready" && state.server).toEqual(BOUND_B);
		page.window.dispatch("focus");
		expect(fake.reads.length).toBe(3);
		controller.stop();
	});
});

describe("recovery from a missing scope", () => {
	test("refreshScope recovers from no_active_organization and tells the other tab, which recovers too", async () => {
		const bus = recordingBus();
		const one = tab(bus);
		const two = tab(bus);
		const extended = extendActions(one.fake.actions, one.fake.registered);
		one.controller.start();
		two.controller.start();
		await answerAll([one, two], () => NO_ACTIVE);
		expect(one.controller.getSnapshot()).toEqual({ status: "no_active_organization" });
		await Bun.sleep(20);
		expect(one.fake.reads.length).toBe(1);
		extended.refreshScope();
		expect(one.controller.getSnapshot().status).toBe("verifying");
		await answerAll([one, two], () => ready(BOUND_A));
		for (const page of [one, two]) {
			const state = page.controller.getSnapshot();
			expect(state.status === "ready" && state.server).toEqual(BOUND_A);
		}
		// Tab one announced; tab two had no ready scope before, so it forwards nothing.
		expect(bus.posts.length).toBe(1);
		one.controller.stop();
		two.controller.stop();
	});

	test("a remote recovery from a terminal state re-reads without posting", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(SIGNED_OUT);
		await flush();
		const sender = new bus.BroadcastChannel("rolebook.scope.v1");
		sender.postMessage(SCOPE_CHANGED_MESSAGE);
		await flush();
		expect(page.controller.getSnapshot().status).toBe("verifying");
		page.fake.reads[1]?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(page.controller.getSnapshot().status).toBe("ready");
		expect(bus.posts.filter((post) => post.sender !== "channel-2")).toEqual([]);
		sender.close();
		page.controller.stop();
	});
});

describe("transport reuse is keyed on scope, resolved base and auth client", () => {
	test("the same scope through another resolved base URL gets a new client and is not announced", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A, BASE_ONE));
		await flush();
		const first = page.controller.getSnapshot();
		page.window.dispatch("focus");
		page.fake.reads[1]?.answer.resolve(ready(BOUND_A, BASE_ONE));
		await flush();
		const same = page.controller.getSnapshot();
		expect(
			same.status === "ready" && first.status === "ready" && same.client === first.client,
		).toBe(true);
		page.window.dispatch("focus");
		page.fake.reads[2]?.answer.resolve(ready(BOUND_A, BASE_TWO));
		await flush();
		const moved = page.controller.getSnapshot();
		expect(
			moved.status === "ready" && first.status === "ready" && moved.client !== first.client,
		).toBe(true);
		expect(moved.status === "ready" && moved.server).toEqual(BOUND_A);
		expect(page.fake.clients.length).toBe(2);
		// The server scope did not change, so nothing is announced.
		expect(bus.posts).toEqual([]);
		// And back: the base changed again, so again a fresh client, never the first one.
		page.window.dispatch("focus");
		page.fake.reads[3]?.answer.resolve(ready(BOUND_A, BASE_ONE));
		await flush();
		const back = page.controller.getSnapshot();
		if (back.status !== "ready" || first.status !== "ready" || moved.status !== "ready")
			throw new Error("not ready");
		expect(back.client).not.toBe(first.client);
		expect(back.client).not.toBe(moved.client);
		page.controller.stop();
	});

	test("two auth clients never share a Sharing client, even for the same scope and base", async () => {
		const one = fakeActions();
		const two = fakeActions();
		const env = environment().env;
		const first = createScopeController({ rolebook: one.actions, env });
		const second = createScopeController({ rolebook: two.actions, env });
		first.start();
		second.start();
		one.reads[0]?.answer.resolve(ready(BOUND_A));
		two.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		const a = first.getSnapshot();
		const b = second.getSnapshot();
		expect(a.status === "ready" && b.status === "ready" && a.client !== b.client).toBe(true);
		expect(one.clients.length).toBe(1);
		expect(two.clients.length).toBe(1);
		first.stop();
		second.stop();
	});

	test("never synthesizes a scope: a terminal answer drops the previous client and nothing is reused later", async () => {
		const page = tab(recordingBus());
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		const first = page.controller.getSnapshot();
		page.controller.localChange();
		page.fake.reads[1]?.answer.resolve(NO_ACTIVE);
		await flush();
		expect(page.controller.getSnapshot()).toEqual({ status: "no_active_organization" });
		page.controller.localChange();
		const verifying = page.controller.getSnapshot();
		expect(verifying.status === "verifying" && verifying.previous).toBeUndefined();
		page.fake.reads[2]?.answer.resolve(ready(BOUND_A));
		await flush();
		const again = page.controller.getSnapshot();
		expect(
			again.status === "ready" && first.status === "ready" && again.client !== first.client,
		).toBe(true);
		page.controller.stop();
	});
});

describe("reentrant subscribers", () => {
	function armed(
		controller: ScopeController,
		when: (state: ScopeState) => boolean,
		act: () => void,
	) {
		let fired = false;
		controller.subscribe(() => {
			if (fired || !when(controller.getSnapshot())) return;
			fired = true;
			act();
		});
	}

	test("stop() from a subscriber during verifying: no read, no timer, no post", async () => {
		const bus = recordingBus();
		const page = environment();
		const fake = fakeActions();
		const env = { ...page.env, BroadcastChannel: bus.BroadcastChannel as never };
		const controller = createScopeController({ rolebook: fake.actions, env, timeoutMs: 20 });
		controller.start();
		fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		armed(
			controller,
			(state) => state.status === "verifying",
			() => controller.stop(),
		);
		const seen = statuses(controller);
		controller.localChange();
		expect(fake.reads.length).toBe(1);
		expect(fake.registered.size).toBe(0);
		await Bun.sleep(40);
		expect(seen).toEqual(["verifying"]);
		expect(bus.posts).toEqual([]);
	});

	test("retry() from a subscriber during verifying: one read, not two, and the local change is announced once", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		armed(
			page.controller,
			(state) => state.status === "verifying",
			() => page.controller.retry(),
		);
		const before = page.fake.reads.length;
		page.controller.localChange();
		expect(page.fake.reads.length).toBe(before + 1);
		const state = page.controller.getSnapshot();
		expect(state.status).toBe("verifying");
		page.fake.reads.at(-1)?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(page.controller.getSnapshot().status).toBe("ready");
		expect(bus.posts.length).toBe(1);
		page.controller.stop();
	});

	test("localChange() from a subscriber during settlement: the superseded read posts nothing; the newer one announces once", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		armed(
			page.controller,
			(state) => state.status === "ready" && state.server.tenant === BOUND_B.tenant,
			() => page.controller.localChange(),
		);
		// A local change whose answer is a new scope: its subscriber reacts with another local change.
		page.controller.localChange();
		page.fake.reads[1]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(page.controller.getSnapshot().status).toBe("verifying");
		expect(bus.posts).toEqual([]);
		expect(page.fake.reads.length).toBe(3);
		page.fake.reads[2]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(bus.posts.length).toBe(1);
		page.controller.stop();
	});

	test("stop() and start() from a subscriber during settlement: the restarted run inherits no announcement", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		armed(
			page.controller,
			(state) => state.status === "ready" && state.server.tenant === BOUND_B.tenant,
			() => {
				page.controller.stop();
				page.controller.start();
			},
		);
		// A local change settles to a new scope; its subscriber restarts the controller at once.
		page.controller.localChange();
		page.fake.reads[1]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(page.fake.reads.length).toBe(3);
		expect(page.fake.reads[1]?.signal?.aborted).toBe(false);
		expect(page.controller.getSnapshot().status).toBe("verifying");
		expect(bus.posts).toEqual([]);
		// The restarted run's own read is a start, not that local change: it posts nothing.
		page.fake.reads[2]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(page.controller.getSnapshot().status).toBe("ready");
		expect(bus.posts).toEqual([]);
		// A local change in the new run is still announced, exactly once.
		page.controller.localChange();
		page.fake.reads[3]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(bus.posts.length).toBe(1);
		page.controller.stop();
	});

	test("a remote read superseded during settlement hands no announcement to the next read", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		armed(
			page.controller,
			(state) => state.status === "ready" && state.server.tenant === BOUND_B.tenant,
			() => page.controller.retry(),
		);
		page.window.dispatch("focus");
		page.fake.reads[1]?.answer.resolve(ready(BOUND_B));
		await flush();
		page.fake.reads[2]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(bus.posts).toEqual([]);
		page.controller.stop();
	});
});

describe("transient failures never sustain a cross-tab exchange", () => {
	test("three tabs whose reads alternately fail with NETWORK go quiet; only the local change is posted", async () => {
		const bus = recordingBus();
		const tabs = [tab(bus), tab(bus), tab(bus)];
		for (const page of tabs) page.controller.start();
		await answerAll(tabs, () => ready(BOUND_A));
		let answered = 0;
		const alternate = (): ScopeRead =>
			answered++ % 2 === 0 ? { kind: "unavailable", code: "NETWORK" } : ready(BOUND_A);
		tabs[0]?.controller.localChange();
		await answerAll(tabs, alternate);
		expect(bus.posts.map((post) => post.sender)).toEqual(["channel-1"]);
		// Focus on every tab, failing again: still nothing posted.
		for (const page of tabs) page.window.dispatch("focus");
		await answerAll(tabs, alternate);
		expect(bus.posts.length).toBe(1);
		const reads = tabs.map((page) => page.fake.reads.length);
		await flush();
		await flush();
		expect(tabs.map((page) => page.fake.reads.length)).toEqual(reads);
		for (const page of tabs) page.controller.stop();
	});

	test("a client that cannot be built after a remote read is not posted; real transitions still are", async () => {
		const bus = recordingBus();
		const page = tab(bus);
		page.controller.start();
		page.fake.reads[0]?.answer.resolve(ready(BOUND_A));
		await flush();
		const build = page.fake.actions.sharingClientFor;
		page.fake.actions.sharingClientFor = () => {
			throw new Error("no client");
		};
		page.window.dispatch("focus");
		page.fake.reads[1]?.answer.resolve(ready(BOUND_B));
		await flush();
		expect(page.controller.getSnapshot()).toEqual({
			status: "unavailable",
			code: "CLIENT_UNAVAILABLE",
		});
		expect(bus.posts).toEqual([]);
		page.fake.actions.sharingClientFor = build;
		page.window.dispatch("focus");
		page.fake.reads[2]?.answer.resolve(ready(BOUND_A));
		await flush();
		page.window.dispatch("focus");
		page.fake.reads[3]?.answer.resolve(SIGNED_OUT);
		await flush();
		expect(bus.posts.length).toBe(1);
		page.controller.stop();
	});
});

describe("the read timeout settles by itself", () => {
	test("a transport that ignores the abort signal is unavailable at the timeout; its late answer is discarded", async () => {
		const bus = recordingBus();
		const page = environment();
		const env = { ...page.env, BroadcastChannel: bus.BroadcastChannel as never };
		let late: ((read: ScopeRead) => void) | undefined;
		let signal: AbortSignal | undefined;
		let reads = 0;
		const fake = fakeActions();
		const actions = {
			...fake.actions,
			fetchScope(received?: AbortSignal) {
				reads += 1;
				signal = received;
				// Never looks at the signal: answers only when told to, long after the timeout.
				return new Promise<ScopeRead>((resolve) => {
					late = resolve;
				});
			},
		};
		const controller = createScopeController({ rolebook: actions, env, timeoutMs: 20 });
		const seen = statuses(controller);
		controller.start();
		await Bun.sleep(40);
		expect(signal?.aborted).toBe(true);
		expect(controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		late?.(ready(BOUND_A));
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		expect(seen).toEqual(["verifying", "unavailable"]);
		// A local change that times out is still announced, once.
		controller.localChange();
		await Bun.sleep(40);
		late?.(ready(BOUND_B));
		await flush();
		expect(controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		expect(bus.posts.length).toBe(1);
		expect(reads).toBe(2);
		controller.stop();
	});

	test("a rejected read and a read answered before the timeout each settle once", async () => {
		const page = tab(recordingBus());
		page.controller.start();
		page.fake.reads[0]?.answer.reject(new Error("offline"));
		await flush();
		expect(page.controller.getSnapshot()).toEqual({ status: "unavailable", code: "NETWORK" });
		page.controller.retry();
		page.fake.reads[1]?.answer.resolve(ready(BOUND_A));
		await flush();
		expect(page.controller.getSnapshot().status).toBe("ready");
		page.controller.stop();
	});
});
