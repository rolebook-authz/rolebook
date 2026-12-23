/** Reconnect backoff, the bound on unanswered commands, and an invalid clock. */
import { afterEach, describe, expect, jest, test } from "bun:test";
import {
	generateSigningKeyPair,
	MAX_FRAME_BYTES,
	signEnvelope,
} from "@rolebook/connector-protocol";
import { FakeCloud } from "@rolebook/connector-protocol/testing";
import {
	type ConsoleConnector,
	type ConsoleConnectorEvent,
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createMemoryConnectorStateStore,
	MAX_PENDING_COMMANDS,
} from "../src/index.js";
import { CONSOLE, ENVIRONMENT, PRIYA, PROJECT, SERVICE_KEY, schema, TENANT } from "./fixture.js";
import { until } from "./support.js";

let cloud: FakeCloud | undefined;
let connector: ConsoleConnector | undefined;
afterEach(async () => {
	await connector?.stop();
	await cloud?.stop();
	connector = undefined;
	cloud = undefined;
});

/** A socket the test drives: it opens, fails or closes when told to. */
class ScriptedSocket extends EventTarget {
	static readonly OPEN = 1;
	static readonly made: ScriptedSocket[] = [];
	readyState = 0;
	readonly sent: string[] = [];
	constructor(readonly url: string) {
		super();
		ScriptedSocket.made.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	open() {
		this.readyState = 1;
		this.dispatchEvent(new Event("open"));
	}
	fail() {
		this.readyState = 3;
		this.dispatchEvent(new Event("error"));
		this.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
	}
	close(code = 1000) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.dispatchEvent(Object.assign(new Event("close"), { code }));
	}
}

async function keys() {
	const key = await generateSigningKeyPair();
	return { key, signingKeys: [{ kid: key.kid, publicKey: key.publicKey }] };
}

function base(
	signingKeys: ConsoleConnectorOptions["signingKeys"],
	overrides: Partial<ConsoleConnectorOptions> = {},
): ConsoleConnectorOptions {
	return {
		url: "ws://127.0.0.1:1/v1/connector",
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKeys,
		sharing: { forTenant: () => ({}) as never },
		consolePrincipal: CONSOLE,
		isTenantEnabled: () => true,
		schema,
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
		// The smallest jitter keeps every delay a few milliseconds: 1, 2, 4, ... times 1 ms.
		random: () => 0.001,
		...overrides,
	};
}

describe("reconnect backoff", () => {
	test("a console that never accepts the connection gets growing delays", async () => {
		ScriptedSocket.made.length = 0;
		const { signingKeys } = await keys();
		const delays: number[] = [];
		connector = createConsoleConnector(
			base(signingKeys, { WebSocket: ScriptedSocket as unknown as typeof WebSocket }),
		);
		connector.events.on("disconnected", (event) => {
			if (event.retryInMs !== undefined) delays.push(event.retryInMs);
		});
		void connector.start().catch(() => undefined);
		for (let i = 0; i < 5; i++) {
			await until(() => ScriptedSocket.made.length > i);
			ScriptedSocket.made[i]?.fail();
		}
		// Without a socket that ever opened, nothing resets the attempt counter.
		expect(delays).toEqual([1, 2, 4, 8, 16]);
	});

	test("only a connection that stayed open for a minute, by the injected clock, resets it", async () => {
		ScriptedSocket.made.length = 0;
		const { signingKeys } = await keys();
		let at = Date.parse("2026-01-01T00:00:00Z");
		const delays: number[] = [];
		connector = createConsoleConnector(
			base(signingKeys, {
				WebSocket: ScriptedSocket as unknown as typeof WebSocket,
				clock: () => new Date(at),
			}),
		);
		connector.events.on("disconnected", (event) => {
			if (event.retryInMs !== undefined) delays.push(event.retryInMs);
		});
		void connector.start().catch(() => undefined);
		const next = async (i: number) => {
			await until(() => ScriptedSocket.made.length > i);
			return ScriptedSocket.made[i] as ScriptedSocket;
		};
		(await next(0)).fail();
		(await next(1)).fail();
		// Opens, but closes again within the minute: not stable.
		const brief = await next(2);
		brief.open();
		at += 59_000;
		brief.close(1006);
		// Opens and stays for a minute: the counter resets.
		const stable = await next(3);
		stable.open();
		at += 60_000;
		stable.close(1006);
		await until(() => delays.length === 4);
		expect(delays).toEqual([1, 2, 4, 1]);
	});

	test("a random option that throws or returns anything but a number in [0, 1] waits the step's longest delay and reconnects", async () => {
		const { signingKeys } = await keys();
		const sources: Record<string, () => unknown> = {
			throws: () => {
				throw new Error("no entropy");
			},
			Infinity: () => Number.POSITIVE_INFINITY,
			"-Infinity": () => Number.NEGATIVE_INFINITY,
			NaN: () => Number.NaN,
			"above 1": () => 1.5,
			negative: () => -0.5,
			undefined: () => undefined,
			// These two compare as inside [0, 1]; only their type rules them out.
			"numeric string": () => "0.5",
			bigint: () => 1n,
		};
		// The scripted sockets need no real I/O, so the fake clock drives every reconnect.
		jest.useFakeTimers();
		try {
			for (const [name, random] of Object.entries(sources)) {
				ScriptedSocket.made.length = 0;
				const delays: (number | undefined)[] = [];
				connector = createConsoleConnector(
					base(signingKeys, {
						random: random as () => number,
						WebSocket: ScriptedSocket as unknown as typeof WebSocket,
					}),
				);
				connector.events.on("disconnected", (event) => delays.push(event.retryInMs));
				void connector.start().catch(() => undefined);
				ScriptedSocket.made[0]?.fail();
				jest.advanceTimersByTime(999);
				expect([name, ScriptedSocket.made.length]).toEqual([name, 1]);
				jest.advanceTimersByTime(1);
				expect([name, ScriptedSocket.made.length]).toEqual([name, 2]);
				ScriptedSocket.made[1]?.fail();
				expect([name, delays]).toEqual([name, [1_000, 2_000]]);
				await connector.stop();
			}
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("stopping from a disconnected listener", () => {
	/** A connector on scripted sockets and fake timers whose listener runs `react` once. */
	async function disconnectOnce(react: (own: ConsoleConnector) => void) {
		ScriptedSocket.made.length = 0;
		const { signingKeys } = await keys();
		jest.useFakeTimers();
		const own = createConsoleConnector(
			base(signingKeys, { WebSocket: ScriptedSocket as unknown as typeof WebSocket }),
		);
		connector = own;
		const delays: (number | undefined)[] = [];
		own.events.on("disconnected", (event) => {
			delays.push(event.retryInMs);
			react(own);
		});
		void own.start().catch(() => undefined);
		ScriptedSocket.made[0]?.fail();
		expect(delays).toEqual([1]);
		return own;
	}
	afterEach(() => {
		jest.useRealTimers();
	});

	test("ends reconnection and leaves no timer armed", async () => {
		await disconnectOnce((own) => void own.stop());
		expect(jest.getTimerCount()).toBe(0);
		jest.advanceTimersByTime(60_000);
		expect(ScriptedSocket.made).toHaveLength(1);
	});

	test("then starting again before the old delay has passed opens one socket", async () => {
		const own = await disconnectOnce((stopping) => void stopping.stop());
		void own.start().catch(() => undefined);
		expect(ScriptedSocket.made).toHaveLength(2);
		jest.advanceTimersByTime(60_000);
		expect(ScriptedSocket.made).toHaveLength(2);
	});

	test("and starting again inside the listener opens one socket", async () => {
		await disconnectOnce((own) => {
			void own.stop();
			void own.start().catch(() => undefined);
		});
		expect(ScriptedSocket.made).toHaveLength(2);
		jest.advanceTimersByTime(60_000);
		expect(ScriptedSocket.made).toHaveLength(2);
	});
});

/** A host callback runs inside the connector, so it may stop or restart it at any of these points. */
describe("a host callback or an old connection never disturbs the current run", () => {
	/** Runs once, the next time the host callback under test is called. */
	let react: (() => void) | undefined;
	const once = () => {
		const run = react;
		react = undefined;
		run?.();
	};
	const restart = () => {
		void connector?.stop();
		void connector?.start().catch(() => undefined);
	};
	const connecting = () => ScriptedSocket.made.filter((made) => made.readyState === 0).length;
	const events: ConsoleConnectorEvent[] = [];
	/** Lets promise continuations run; the fake clock does not hold them back. */
	const settle = async () => {
		for (let i = 0; i < 100; i++) await Promise.resolve();
	};

	async function started(overrides: Partial<ConsoleConnectorOptions> = {}) {
		ScriptedSocket.made.length = 0;
		events.length = 0;
		react = undefined;
		const { signingKeys } = await keys();
		jest.useFakeTimers();
		const own = createConsoleConnector(
			base(signingKeys, {
				WebSocket: ScriptedSocket as unknown as typeof WebSocket,
				...overrides,
			}),
		);
		connector = own;
		for (const type of [
			"connected",
			"disconnected",
			"halted",
			"command",
			"frame_rejected",
		] as const)
			own.events.on(type, (event) => events.push(event));
		void own.start().catch(() => undefined);
		return ScriptedSocket.made[0] as ScriptedSocket;
	}
	afterEach(() => {
		jest.useRealTimers();
	});

	const random = () => {
		once();
		return 0.001;
	};
	const clock = () => {
		once();
		return new Date();
	};

	for (const [name, overrides] of [
		["random", { random }],
		["clock", { clock }],
	] as const) {
		test(`a ${name} option that stops the connector cancels the retry`, async () => {
			const first = await started(overrides);
			first.open();
			await settle();
			react = () => void connector?.stop();
			first.fail();
			const timers = jest.getTimerCount();
			// A later start is the only connection, also once the old delay has passed.
			void connector?.start().catch(() => undefined);
			jest.advanceTimersByTime(5);
			expect({
				timers,
				sockets: ScriptedSocket.made.length,
				connecting: connecting(),
				events,
			}).toEqual({ timers: 0, sockets: 2, connecting: 1, events: [] });
		});

		test(`a ${name} option that restarts the connector leaves one retry and the new run's backoff`, async () => {
			const first = await started(overrides);
			first.open();
			await settle();
			react = restart;
			first.fail();
			ScriptedSocket.made[1]?.fail();
			const timers = jest.getTimerCount();
			jest.advanceTimersByTime(5);
			expect({
				timers,
				sockets: ScriptedSocket.made.length,
				connecting: connecting(),
				events,
			}).toEqual({
				// The sweep interval and one reconnect timer.
				timers: 2,
				sockets: 3,
				connecting: 1,
				// The new run's own first delay: the old close did not count as one of its attempts.
				events: [{ type: "disconnected", code: 1006, retryInMs: 1 }],
			});
		});
	}

	test("a clock that stops the connector as the connection opens leaves no idle timer", async () => {
		const first = await started({ clock });
		react = () => void connector?.stop();
		first.open();
		expect(jest.getTimerCount()).toBe(0);
	});

	test("a clock that stops the connector as the console accepts it starts no audit delivery", async () => {
		let claims = 0;
		const first = await started({
			clock,
			audit: {
				outbox: {
					claim: async () => {
						claims++;
						return [];
					},
					acknowledge: async () => true,
					retry: async () => true,
					quarantine: async () => true,
				} as never,
				toEvent: () => undefined,
			},
		});
		first.open();
		await settle();
		react = () => void connector?.stop();
		first.dispatchEvent(
			Object.assign(new Event("message"), {
				data: JSON.stringify({
					type: "hello.ok",
					v: 1,
					sessionId: "ses_1",
					serverTime: new Date().toISOString(),
					heartbeatMs: 20_000,
					primary: true,
					desiredPolicy: null,
					signingKeys: [],
				}),
			}),
		);
		await settle();
		// The clock ran: the frame was accepted and reached the sweep.
		expect(react).toBeUndefined();
		expect([claims, events, jest.getTimerCount()]).toEqual([0, [], 0]);
	});

	test("a hello finished after its connection was replaced does not halt the replacement", async () => {
		let release: (seq: number) => void = () => undefined;
		const held = new Promise<number>((resolve) => {
			release = resolve;
		});
		let reads = 0;
		const first = await started({
			// No hello fits a frame, so every hello that completes on a current connection halts.
			schema: { ...schema, app: { name: "x".repeat(MAX_FRAME_BYTES) } } as never,
			state: {
				...createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
				highestCommittedSeq: () => (reads++ === 0 ? held : Promise.resolve(0)),
			},
		});
		connector?.events.on("halted", () => void connector?.start().catch(() => undefined));
		first.open();
		first.fail();
		jest.advanceTimersByTime(1);
		expect(ScriptedSocket.made).toHaveLength(2);
		release(0);
		await settle();
		expect({ sockets: ScriptedSocket.made.length, connecting: connecting(), events }).toEqual({
			sockets: 2,
			connecting: 1,
			events: [{ type: "disconnected", code: 1006, retryInMs: 1 }],
		});
		// The replacement's own hello still halts, and only then may the listener start again.
		ScriptedSocket.made[1]?.open();
		await settle();
		expect(events.slice(1)).toEqual([
			{ type: "disconnected", code: 4400 },
			{ type: "halted", code: 4400 },
		]);
		expect(ScriptedSocket.made).toHaveLength(3);
		expect(connecting()).toBe(1);
	});

	test("a change whose connection closed while its signature was checked is not started", async () => {
		const { key, signingKeys } = await keys();
		let ran = 0;
		const first = await started({
			signingKeys,
			sharing: {
				forTenant: () =>
					({
						execute: async () => {
							ran++;
							return { ok: true, code: "APPLIED", sharingRevision: "r1" };
						},
					}) as never,
			},
		});
		jest.useRealTimers();
		first.open();
		const at = Date.now();
		const frame = await signEnvelope(
			{
				type: "command",
				v: 1,
				id: "rcmd_stale",
				commandId: "rcmd_stale",
				environmentId: ENVIRONMENT,
				seq: 1,
				issuedAt: new Date(at).toISOString(),
				expiresAt: new Date(at + 30_000).toISOString(),
				kid: key.kid,
				name: "sharing.execute",
				params: {
					tenantId: TENANT,
					change: { kind: "grantRole", resource: PROJECT, subject: PRIYA, role: "viewer" },
				},
			},
			key.privateKey,
		);
		first.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
		// The change is taken from the queue, and its signature check begins, in microtasks.
		await Promise.resolve();
		first.fail();
		// Stopping waits for every command that was started.
		await connector?.stop();
		expect(ran).toBe(0);
		expect(events.filter((event) => event.type === "command")).toEqual([]);
	});
});

describe("unanswered commands are bounded", () => {
	test("a console that sends more than the bound has its connection closed", async () => {
		const { key, signingKeys } = await keys();
		cloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: key,
		});
		let release: () => void = () => undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const events: ConsoleConnectorEvent[] = [];
		connector = createConsoleConnector(
			base(signingKeys, {
				url: cloud.url,
				sharing: {
					forTenant: () =>
						({
							execute: async () => {
								await blocked;
								return { ok: false, code: "FORBIDDEN" };
							},
						}) as never,
				},
			}),
		);
		for (const type of ["frame_rejected", "disconnected"] as const)
			connector.events.on(type, (event) => events.push(event));
		await connector.start();
		await cloud.nextFrame("hello", 3000);
		try {
			const change = {
				tenantId: TENANT,
				change: { kind: "grantRole" as const, resource: PROJECT, subject: PRIYA, role: "viewer" },
			};
			// Each change waits behind the first, which Sharing never answers.
			for (let seq = 1; seq <= MAX_PENDING_COMMANDS + 1; seq++)
				await cloud.signAndSend("sharing.execute", change, { seq });
			await until(() => events.some((event) => event.type === "disconnected"));
			expect(events).toContainEqual({ type: "frame_rejected", reason: "overloaded" });
			expect(events.find((event) => event.type === "disconnected")).toMatchObject({ code: 4429 });
		} finally {
			release();
		}
	});
});

describe("duplicate envelopes", () => {
	test("a completed result is forgotten after the dedup window", async () => {
		const { key, signingKeys } = await keys();
		cloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: key,
		});
		let shift = 0;
		connector = createConsoleConnector(
			base(signingKeys, { url: cloud.url, clock: () => new Date(Date.now() + shift) }),
		);
		await connector.start();
		await cloud.nextFrame("hello", 3000);
		const lookup = (commandId: string) => ({
			tenantId: TENANT,
			commandId,
			resource: PROJECT,
			executeExpiresAt: new Date(Date.now() + shift + 60_000).toISOString(),
		});
		await cloud.signAndSend("command.lookup", lookup("cmd_a"), { id: "rcmd_fixed" });
		expect(await cloud.nextFrame("command.result", 3000)).toMatchObject({ ok: true });
		// Within the window the same envelope ID with another body is a mismatch.
		await cloud.signAndSend("command.lookup", lookup("cmd_b"), { id: "rcmd_fixed" });
		expect(await cloud.nextFrame("command.result", 3000)).toMatchObject({
			ok: false,
			error: { code: "DUPLICATE_MISMATCH" },
		});
		shift = 11 * 60_000;
		cloud.advanceClock(shift);
		await cloud.signAndSend("command.lookup", lookup("cmd_b"), { id: "rcmd_fixed" });
		expect(await cloud.nextFrame("command.result", 3000)).toMatchObject({ ok: true });
	});
});

describe("an invalid clock fails closed", () => {
	test("a command verified against an invalid clock is refused", async () => {
		const { key, signingKeys } = await keys();
		cloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: key,
		});
		let broken = false;
		let ran = false;
		connector = createConsoleConnector(
			base(signingKeys, {
				url: cloud.url,
				clock: () => (broken ? new Date(Number.NaN) : new Date()),
				sharing: {
					forTenant: () =>
						({
							execute: async () => {
								ran = true;
								return { ok: true, code: "APPLIED", sharingRevision: "r1" };
							},
						}) as never,
				},
			}),
		);
		await connector.start();
		await cloud.nextFrame("hello", 3000);
		broken = true;
		await cloud.signAndSend("sharing.execute", {
			tenantId: TENANT,
			change: { kind: "grantRole", resource: PROJECT, subject: PRIYA, role: "viewer" },
		});
		expect(await cloud.nextFrame("command.result", 3000)).toMatchObject({
			ok: false,
			error: { code: "CLOCK_SKEW" },
		});
		expect(ran).toBe(false);
	});
});

describe("sweeping waits for an accepted hello", () => {
	test("nothing is swept, at start or before a change, until the console accepts the clock", async () => {
		ScriptedSocket.made.length = 0;
		const { key, signingKeys } = await keys();
		const { signEnvelope } = await import("@rolebook/connector-protocol");
		const state = createMemoryConnectorStateStore({ environmentId: ENVIRONMENT });
		const params = {
			tenantId: TENANT,
			change: { kind: "grantRole" as const, resource: PROJECT, subject: PRIYA, role: "viewer" },
		};
		await state.admitCommand({
			tenantId: TENANT,
			commandId: "cmd_old",
			seq: 1,
			payloadHash: "a".repeat(64),
			resourceType: PROJECT.type,
			resourceId: PROJECT.id,
			expiresAt: Date.now() - 1_000,
		});
		const calls: unknown[] = [];
		connector = createConsoleConnector(
			base(signingKeys, {
				WebSocket: ScriptedSocket as unknown as typeof WebSocket,
				state,
				sharing: {
					forTenant: () =>
						({
							execute: async (command: unknown) => {
								calls.push(command);
								return { ok: true, code: "APPLIED", sharingRevision: "r" };
							},
						}) as never,
				},
			}),
		);
		void connector.start().catch(() => undefined);
		await until(() => ScriptedSocket.made.length === 1);
		const socket = ScriptedSocket.made[0] as ScriptedSocket;
		socket.open();
		await until(() => socket.sent.some((frame) => frame.includes('"hello"')));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await state.readReceipt("cmd_old"))?.state).toBe("pending");
		const now = Date.now();
		const frame = await signEnvelope(
			{
				type: "command",
				v: 1,
				id: "rcmd_change",
				commandId: "rcmd_change",
				environmentId: ENVIRONMENT,
				seq: 2,
				issuedAt: new Date(now).toISOString(),
				expiresAt: new Date(now + 30_000).toISOString(),
				kid: key.kid,
				name: "sharing.execute",
				params,
			},
			key.privateKey,
		);
		socket.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
		await until(() => socket.sent.some((sent) => sent.includes('"command.result"')));
		// The old admission was not swept, so the change waits behind it.
		expect(socket.sent.find((sent) => sent.includes('"command.result"'))).toContain('"BUSY"');
		expect((await state.readReceipt("cmd_old"))?.state).toBe("pending");
		expect(calls).toHaveLength(0);
	});
});

test("negotiated decision batches split within frame bounds and await session acknowledgements", async () => {
	const { key, signingKeys } = await keys();
	cloud = new FakeCloud().start({
		port: 0,
		environmentId: ENVIRONMENT,
		serviceKey: SERVICE_KEY,
		signingKey: key,
	});
	let enabled = true;
	connector = createConsoleConnector(
		base(signingKeys, {
			url: cloud.url,
			enableDecisionEvents: true,
			commandTimeoutMs: 1000,
			isTenantEnabled: () => enabled,
		}),
	);
	let connected = false;
	connector.events.on("connected", () => {
		connected = true;
	});
	await connector.start();
	expect((await cloud.nextFrame("hello")).capabilities).toContain("decision.events");
	await until(() => connected);
	const { createDecisionEvent } = await import("@rolebook/core");
	const event = createDecisionEvent({
		surface: "core",
		tenantId: TENANT,
		operation: "project:read",
		evaluatedAt: 1,
		actor: PRIYA,
		resource: PROJECT,
		guarantee: "best-effort",
		code: "ALLOWED",
		outcome: "allowed",
		allowlistedAttributes: { note: "z".repeat(7800) },
	});
	const events = Array.from({ length: 180 }, () => event);
	for (const bad of [
		{ ...event, tenantId: "other" },
		{ ...event, evaluatedAt: -1 },
	]) {
		await expect(connector.sendDecisionEvents(TENANT, [...events, bad])).rejects.toThrow();
		await expect(cloud.nextFrame("decision.batch", 20)).rejects.toThrow("Timed out");
	}
	const delivery = connector.sendDecisionEvents(TENANT, events, 7);
	events.length = 0;
	const first = await cloud.nextFrame("decision.batch");
	expect(first.events.length).toBeLessThan(180);
	expect(first.droppedSinceLastBatch).toBe(7);
	cloud.send({ type: "decision.ack", v: 1, batchId: first.batchId });
	const last = await cloud.nextFrame("decision.batch");
	expect(last.events.length + first.events.length).toBe(180);
	expect(last.droppedSinceLastBatch).toBe(0);
	cloud.send({ type: "decision.ack", v: 1, batchId: last.batchId });
	await delivery;
	const missingAck = connector.sendDecisionEvents(TENANT, [event]);
	await cloud.nextFrame("decision.batch");
	await expect(missingAck).rejects.toThrow("timed out");
	enabled = false;
	await expect(connector.sendDecisionEvents(TENANT, [event])).rejects.toThrow("unavailable");
});

test.each([false, true])(
	"an older Console cannot receive decision batches (offered %s)",
	async (enabled) => {
		ScriptedSocket.made.length = 0;
		const { key, signingKeys } = await keys();
		connector = createConsoleConnector(
			base(signingKeys, {
				WebSocket: ScriptedSocket as unknown as typeof WebSocket,
				...(enabled ? { enableDecisionEvents: true } : {}),
			}),
		);
		const started = connector.start();
		const socket = ScriptedSocket.made[0];
		if (!socket) throw Error("missing socket");
		socket.open();
		await started;
		await until(() => socket.sent.length > 0);
		const hello = JSON.parse(socket.sent[0] as string);
		expect(hello.capabilities.includes("decision.events")).toBe(enabled);
		socket.dispatchEvent(
			new MessageEvent("message", {
				data: JSON.stringify({
					type: "hello.ok",
					v: 1,
					sessionId: "old",
					serverTime: new Date().toISOString(),
					heartbeatMs: 20000,
					primary: true,
					desiredPolicy: null,
					signingKeys: [{ kid: key.kid, status: "active" }],
				}),
			}),
		);
		await expect(connector.sendDecisionEvents(TENANT, [])).rejects.toThrow("unavailable");
		expect(socket.sent).toHaveLength(1);
	},
);
