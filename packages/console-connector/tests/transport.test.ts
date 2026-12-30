/** Reconnect backoff, the bound on unanswered commands, and an invalid clock. */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import {
	DecisionEventWire,
	generateSigningKeyPair,
	MAX_FRAME_BYTES,
	signEnvelope,
} from "@rolebook/console-protocol";
import { FakeCloud } from "@rolebook/console-protocol/testing";
import { createDecisionEvent } from "@rolebook/core";
import { GUARDRAILS_KEY, guardrailsHash, storedGuardrails } from "../src/guardrails.js";
import {
	type ConnectorStateStore,
	type ConsoleConnector,
	type ConsoleConnectorEvent,
	type ConsoleConnectorOptions,
	createConsoleConnector,
	createConsoleGuardrails,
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
	/** Whether the connector called `close()`. */
	closed = false;
	/** Whether the connection is over, whatever `readyState` says. */
	ended = false;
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
	/** The connection closes from the other side. */
	drop(code: number) {
		this.readyState = 3;
		this.over(code);
	}
	protected over(code: number) {
		this.ended = true;
		this.dispatchEvent(Object.assign(new Event("close"), { code }));
	}
	close(code = 1000) {
		this.closed = true;
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.dispatchEvent(Object.assign(new Event("close"), { code }));
	}
}

/** Like a real socket, it stays CLOSING until a later `close` event. */
class ClosingSocket extends ScriptedSocket {
	override close() {
		this.closed = true;
		if (this.readyState < 2) this.readyState = 2;
	}
}

/** A host's own class whose state still reads as open after `close()` or the `close` event. */
class DelayedSocket extends ScriptedSocket {
	override close() {
		this.closed = true;
	}
	override drop(code: number) {
		this.over(code);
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
		jest.advanceTimersByTime(59_999);
		expect(ScriptedSocket.made).toHaveLength(2);
	});

	test("and starting again inside the listener opens one socket", async () => {
		await disconnectOnce((own) => {
			void own.stop();
			void own.start().catch(() => undefined);
		});
		expect(ScriptedSocket.made).toHaveLength(2);
		jest.advanceTimersByTime(59_999);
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
	const stop = () => void connector?.stop();
	const restart = () => {
		stop();
		void connector?.start().catch(() => undefined);
	};
	const connecting = () => ScriptedSocket.made.filter((made) => made.readyState === 0).length;
	const events: ConsoleConnectorEvent[] = [];
	/** Lets promise continuations run; the fake clock does not hold them back. */
	const settle = async () => {
		for (let i = 0; i < 100; i++) await Promise.resolve();
	};

	async function started(
		overrides: Partial<ConsoleConnectorOptions> = {},
		timers: "fake" | "real" = "fake",
	) {
		ScriptedSocket.made.length = 0;
		events.length = 0;
		react = undefined;
		const { signingKeys } = await keys();
		if (timers === "fake") {
			jest.useFakeTimers();
			expect(jest.getTimerCount()).toBe(0);
		}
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
			"audit",
			"frame_rejected",
		] as const)
			own.events.on(type, (event) => events.push(event));
		void own.start().catch(() => undefined);
		return ScriptedSocket.made[0] as ScriptedSocket;
	}
	afterEach(async () => {
		// While its timers are still the fake ones, so none is left for the next test.
		await connector?.stop();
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

	/** Lets real I/O finish, such as a signature check. Fake timers leave `setImmediate` alone. */
	const turns = async (check: () => boolean) => {
		for (let i = 0; i < 100_000 && !check(); i++)
			await new Promise<void>((resolve) => setImmediate(resolve));
		expect(check()).toBe(true);
	};
	/** Runs `act` and waits until the signature check it leads to has finished. */
	async function checked(act: () => void) {
		const verify = spyOn(crypto.subtle, "verify");
		try {
			act();
			await turns(() => verify.mock.results.length > 0);
			await verify.mock.results[0]?.value;
			await settle();
		} finally {
			verify.mockRestore();
		}
	}
	const sentTypes = (socket: ScriptedSocket) =>
		socket.sent.map((data) => (JSON.parse(data) as { type: string }).type);
	const receive = (socket: ScriptedSocket, data: string) =>
		socket.dispatchEvent(Object.assign(new Event("message"), { data }));
	/** The console accepts the connection. */
	const accepted = (socket: ScriptedSocket, primary = false, decisionEvents = false) =>
		receive(
			socket,
			JSON.stringify({
				type: "hello.ok",
				v: 1,
				sessionId: "ses_1",
				serverTime: new Date().toISOString(),
				heartbeatMs: 20_000,
				primary,
				desiredPolicy: null,
				signingKeys: [],
				...(decisionEvents ? { decisionEvents } : {}),
			}),
		);
	const grant = { kind: "grantRole", resource: PROJECT, subject: PRIYA, role: "viewer" };
	/** A signed change, as the console sends it. */
	async function signedChange(
		key: Awaited<ReturnType<typeof generateSigningKeyPair>>,
		change: Record<string, unknown> = grant,
	) {
		const at = Date.now();
		return JSON.stringify(
			await signEnvelope(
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
					params: { tenantId: TENANT, change } as never,
				},
				key.privateKey,
			),
		);
	}
	/** A Sharing instance that counts the changes it applies. */
	function counting() {
		const applied = { count: 0 };
		const execute = async () => {
			applied.count++;
			return { ok: true, code: "APPLIED", sharingRevision: "r1" };
		};
		return { applied, sharing: { forTenant: () => ({ execute }) as never } };
	}
	const outbox = (claim: () => void) => ({
		outbox: {
			claim: async () => {
				claim();
				return [];
			},
			acknowledge: async () => true,
			retry: async () => true,
			quarantine: async () => true,
		} as never,
		toEvent: () => undefined,
	});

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
		const first = await started({ clock, audit: outbox(() => claims++) });
		first.open();
		await settle();
		react = stop;
		accepted(first, true);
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
		const { applied, sharing } = counting();
		const first = await started({ signingKeys, sharing }, "real");
		first.open();
		receive(first, await signedChange(key));
		// The change is taken from the queue, and its signature check begins, in microtasks.
		await Promise.resolve();
		first.fail();
		// Stopping waits for every command that was started.
		await connector?.stop();
		expect(applied.count).toBe(0);
		// Neither `command.ack` nor `command.result`.
		expect(sentTypes(first)).toEqual(["hello"]);
		expect(events.filter((event) => event.type === "command")).toEqual([]);
	});

	test("a change nobody signed is not reported once its connection closed during the check", async () => {
		const { key, signingKeys } = await keys();
		const first = await started({ signingKeys }, "real");
		first.open();
		const forged = { ...JSON.parse(await signedChange(key)), seq: 2 };
		receive(first, JSON.stringify(forged));
		await Promise.resolve();
		first.fail();
		await connector?.stop();
		expect(events.filter((event) => event.type === "command")).toEqual([]);
	});

	test("a change is not started when the clock read before it is remembered stops the connector", async () => {
		const { key, signingKeys } = await keys();
		const { applied, sharing } = counting();
		const first = await started({ signingKeys, sharing, clock }, "real");
		first.open();
		await settle();
		const change = await signedChange(key);
		let stopping = false;
		// The first read is for the signature check, the second for the duplicate check.
		react = () => {
			react = () => {
				stopping = true;
				stop();
			};
		};
		receive(first, change);
		await until(() => stopping);
		await connector?.stop();
		expect(applied.count).toBe(0);
		// Neither `command.ack` nor `command.result`.
		expect(sentTypes(first)).toEqual(["hello"]);
		expect(events).toEqual([]);
	});

	test("a change is not started when the clock restarts the connector and the old socket still reads as open", async () => {
		const { key, signingKeys } = await keys();
		const { applied, sharing } = counting();
		const first = await started(
			{ signingKeys, sharing, clock, WebSocket: DelayedSocket as unknown as typeof WebSocket },
			"real",
		);
		first.open();
		await settle();
		const change = await signedChange(key);
		let old: Promise<void> | undefined;
		react = () => {
			react = () => {
				old = connector?.stop();
				void connector?.start().catch(() => undefined);
			};
		};
		receive(first, change);
		await until(() => old !== undefined);
		// It waits for the change, had it been started.
		await old;
		expect(first.readyState).toBe(1);
		expect(applied.count).toBe(0);
		expect(sentTypes(first)).toEqual(["hello"]);
		expect(events).toEqual([]);
		expect(ScriptedSocket.made).toHaveLength(2);
	});

	test("a change is not started when the clock read before it is remembered closes the socket", async () => {
		const { key, signingKeys } = await keys();
		const { applied, sharing } = counting();
		const first = await started({
			signingKeys,
			sharing,
			clock,
			WebSocket: ClosingSocket as unknown as typeof WebSocket,
		});
		first.open();
		await settle();
		const change = await signedChange(key);
		react = () => {
			react = () => first.close();
		};
		await checked(() => receive(first, change));
		expect(first.readyState).toBe(2);
		await connector?.stop();
		expect(applied.count).toBe(0);
		expect(sentTypes(first)).toEqual(["hello"]);
		expect(events).toEqual([]);
	});

	/** Ways a connection ends whose socket does not simply become CLOSED at once. */
	const ENDS = [
		// It stays the current one until its `close` event.
		[
			"began to close",
			ClosingSocket,
			(socket: ScriptedSocket) => void receive(socket, "{}"),
			[{ type: "frame_rejected", reason: "malformed" }],
		],
		// Its state still reads as open.
		["was replaced", DelayedSocket, restart, []],
	] as const;
	for (const kind of ["valid", "forged"] as const)
		for (const [ended, socketClass, end, reported] of ENDS)
			for (const queued of [false, true])
				test(`a ${kind} change whose connection ${ended} ${queued ? "while it was queued" : "during the signature check"} has no effect`, async () => {
					const { key, signingKeys } = await keys();
					const { applied, sharing } = counting();
					let reads = 0;
					const first = await started({
						signingKeys,
						sharing,
						WebSocket: socketClass as unknown as typeof WebSocket,
						clock: () => {
							reads++;
							return new Date();
						},
					});
					first.open();
					await settle();
					const signed = await signedChange(key);
					const change =
						kind === "valid" ? signed : JSON.stringify({ ...JSON.parse(signed), seq: 2 });
					reads = 0;
					if (queued) {
						receive(first, change);
						end(first);
						await settle();
					} else
						await checked(() => {
							receive(first, change);
							void Promise.resolve().then(() => end(first));
						});
					// A signature check that had begun has read the clock once.
					expect(reads).toBe(queued ? 0 : 1);
					await connector?.stop();
					expect(applied.count).toBe(0);
					expect(sentTypes(first)).toEqual(["hello"]);
					expect(events).toEqual([...reported]);
				});

	for (const [ended, socketClass, end] of ENDS)
		test(`a stored result whose connection ${ended} during its tenant check reads no clock`, async () => {
			const { key, signingKeys } = await keys();
			const { applied, sharing } = counting();
			let reads = 0;
			let gate: Promise<void> | undefined;
			let asked = 0;
			const first = await started({
				signingKeys,
				sharing,
				WebSocket: socketClass as unknown as typeof WebSocket,
				clock: () => {
					reads++;
					return new Date();
				},
				isTenantEnabled: async () => {
					asked++;
					await gate;
					return true;
				},
			});
			first.open();
			await settle();
			const change = await signedChange(key);
			receive(first, change);
			await turns(() => sentTypes(first).includes("command.result"));
			await settle();
			let release: () => void = () => undefined;
			gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			asked = 0;
			receive(first, change);
			await turns(() => asked === 1);
			end(first);
			reads = 0;
			release();
			await settle();
			expect({ reads, applied: applied.count, connecting: connecting() }).toEqual({
				reads: 0,
				applied: 1,
				connecting: ended === "was replaced" ? 1 : 0,
			});
			expect(sentTypes(first)).toEqual(["hello", "command.ack", "command.result"]);
		});

	for (const [name, act, sockets] of [
		["stops", stop, 1],
		["restarts", restart, 2],
	] as const) {
		test(`a clock that ${name} the connector as a connection closes keeps random from being asked`, async () => {
			let asked = 0;
			const first = await started({
				clock,
				random: () => {
					asked++;
					stop();
					return 0.001;
				},
			});
			first.open();
			await settle();
			react = act;
			first.fail();
			expect({ asked, sockets: ScriptedSocket.made.length, connecting: connecting() }).toEqual({
				asked: 0,
				sockets,
				connecting: sockets - 1,
			});
		});

		test(`a clock that ${name} the connector before a sweep keeps the store from being swept`, async () => {
			let sweeps = 0;
			const first = await started({
				clock,
				state: {
					...createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
					sweep: async () => void sweeps++,
				},
			});
			first.open();
			await settle();
			react = act;
			accepted(first);
			expect(react).toBeUndefined();
			expect({ sweeps, events, connecting: connecting() }).toEqual({
				sweeps: 0,
				events: [],
				connecting: sockets - 1,
			});
		});

		test(`a WebSocket class that ${name} the connector while constructed leaves no extra socket`, async () => {
			class ReentrantSocket extends ScriptedSocket {
				constructor(url: string) {
					super(url);
					once();
				}
			}
			const first = await started({ WebSocket: ReentrantSocket as unknown as typeof WebSocket });
			first.fail();
			react = act;
			jest.advanceTimersByTime(1);
			// The reconnect's own socket is closed; only a restart's is left.
			expect(ScriptedSocket.made.slice(1).map((made) => made.readyState)).toEqual(
				[3, 0].slice(0, sockets),
			);
			// The same during `start()`, which then opened nothing and says so.
			await connector?.stop();
			ScriptedSocket.made.length = 0;
			react = act;
			let failed: unknown;
			connector?.start().catch((error) => {
				failed = error;
			});
			await settle();
			expect(failed).toEqual(new Error("Connection failed"));
			expect(ScriptedSocket.made.map((made) => made.readyState)).toEqual([3, 0].slice(0, sockets));
		});
	}

	test("an audit outbox that stops the connector while it is claimed from is not reported connected", async () => {
		const first = await started({ audit: outbox(once) });
		first.open();
		await settle();
		react = stop;
		accepted(first, true);
		await settle();
		expect(react).toBeUndefined();
		expect([events, jest.getTimerCount()]).toEqual([[], 0]);
	});

	test("a terminal close from the console ends sweeping", async () => {
		let sweeps = 0;
		const first = await started({
			state: {
				...createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
				sweep: async () => void sweeps++,
			},
		});
		first.open();
		await settle();
		accepted(first);
		jest.advanceTimersByTime(10_000);
		expect(sweeps).toBe(2);
		first.close(4401);
		// Each sweep call's own time limit is cleared once the call has settled.
		await settle();
		expect(jest.getTimerCount()).toBe(0);
		jest.advanceTimersByTime(20_000);
		expect(sweeps).toBe(2);
	});

	test("halting because no hello fits leaves no timer", async () => {
		const first = await started({
			schema: { ...schema, app: { name: "x".repeat(MAX_FRAME_BYTES) } } as never,
		});
		first.open();
		await settle();
		expect(events.at(-1)).toEqual({ type: "halted", code: 4400 });
		expect(jest.getTimerCount()).toBe(0);
	});

	test("a clock that restarts the connector while a hello is built does not halt the new run", async () => {
		const first = await started({
			clock,
			schema: { ...schema, app: { name: "x".repeat(MAX_FRAME_BYTES) } } as never,
		});
		first.open();
		// The next read is the one for the hello frame itself, which then fits no frame.
		react = restart;
		await settle();
		expect(react).toBeUndefined();
		expect({ events, connecting: connecting() }).toEqual({ events: [], connecting: 1 });
	});

	test("a hello is not sent on the old socket when its last clock read restarts the connector", async () => {
		const first = await started({
			clock,
			WebSocket: DelayedSocket as unknown as typeof WebSocket,
		});
		first.open();
		// The next read is the one for the hello frame itself.
		react = restart;
		await settle();
		expect(react).toBeUndefined();
		expect({ state: first.readyState, sent: first.sent }).toEqual({ state: 1, sent: [] });
		expect(ScriptedSocket.made).toHaveLength(2);
	});

	test("a disconnected listener that starts again on a terminal close still gets halted, and its run keeps sweeping", async () => {
		const first = await started();
		connector?.events.on("disconnected", () => void connector?.start().catch(() => undefined));
		first.open();
		await settle();
		first.close(4401);
		expect(events).toEqual([
			{ type: "disconnected", code: 4401 },
			{ type: "halted", code: 4401 },
		]);
		expect({ sockets: ScriptedSocket.made.length, connecting: connecting() }).toEqual({
			sockets: 2,
			connecting: 1,
		});
		// The new run's sweep interval and connect timeout.
		expect(jest.getTimerCount()).toBe(2);
	});

	describe("a connection that times out", () => {
		/** Reads as closing, as Node's does, until a `close` event that a silent peer never causes. */
		const silent = { WebSocket: ClosingSocket as unknown as typeof WebSocket };
		const timedOut = { type: "disconnected", code: 4408, retryInMs: 1 } as const;

		test("is replaced without its close event, and its late events are ignored", async () => {
			const { signingKeys, key } = await keys();
			const { applied, sharing } = counting();
			let claims = 0;
			const first = await started({
				...silent,
				signingKeys,
				sharing,
				enableDecisionEvents: true,
				audit: { ...outbox(() => claims++), pollMs: 60_000 },
			});
			first.open();
			await settle();
			accepted(first, true, true);
			await settle();
			expect(events).toEqual([{ type: "connected", primary: true }]);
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
			});
			// Past the acknowledgement timeout, so that only the ended session refuses it.
			jest.advanceTimersByTime(59_000);
			const delivery = (connector as ConsoleConnector).sendDecisionEvents(TENANT, [event]).then(
				() => "delivered",
				(error: Error) => error.message,
			);
			await settle();
			expect(sentTypes(first)).toEqual(["hello", "decision.batch"]);
			events.length = 0;
			const claimed = claims;
			jest.advanceTimersByTime(1_000);
			expect([first.closed, first.readyState, events]).toEqual([true, 2, [timedOut]]);
			expect(await delivery).toBe("Decision session ended");
			jest.advanceTimersByTime(1);
			expect(ScriptedSocket.made).toHaveLength(2);

			// The old peer answers after all: nothing it says reaches the connector, not even a
			// terminal close code.
			accepted(first, true, true);
			receive(first, await signedChange(key));
			first.dispatchEvent(new Event("open"));
			first.drop(4401);
			await settle();
			jest.advanceTimersByTime(59_000);
			await settle();
			expect([events, applied.count, claims]).toEqual([[timedOut], 0, claimed]);
			expect(sentTypes(first)).toEqual(["hello", "decision.batch"]);
			expect(ScriptedSocket.made).toHaveLength(2);

			const second = ScriptedSocket.made[1] as ScriptedSocket;
			second.open();
			await settle();
			accepted(second, true);
			await settle();
			expect(events).toEqual([timedOut, { type: "connected", primary: true }]);
			expect(claims).toBeGreaterThan(claimed);
		});

		test("is replaced when the peer never answers a close the connector began", async () => {
			const first = await started(silent);
			first.open();
			await settle();
			receive(first, "not a frame");
			expect([first.closed, first.readyState]).toEqual([true, 2]);
			jest.advanceTimersByTime(60_001);
			expect(events).toEqual([{ type: "frame_rejected", reason: "malformed" }, timedOut]);
			expect(ScriptedSocket.made).toHaveLength(2);
		});

		for (const [name, react, sockets] of [
			["throws", () => undefined, 2],
			["stops the connector", stop, 1],
			["restarts the connector", restart, 2],
		] as const)
			test(`is given up on when closing it ${name}`, async () => {
				class HostileSocket extends ScriptedSocket {
					override close() {
						this.closed = true;
						if (ScriptedSocket.made[0] !== this || this.readyState === 3) return;
						this.readyState = 3;
						react();
						throw new Error("close failed");
					}
				}
				const first = await started({ WebSocket: HostileSocket as unknown as typeof WebSocket });
				first.open();
				await settle();
				jest.advanceTimersByTime(60_001);
				expect(ScriptedSocket.made).toHaveLength(sockets);
				expect(events).toEqual(name === "throws" ? [timedOut] : []);
			});

		test("before it opened rejects start(), and is retried with growing delays", async () => {
			await started(silent);
			await connector?.stop();
			const opening = (connector as ConsoleConnector).start().then(
				() => "started",
				(error: Error) => error.message,
			);
			jest.advanceTimersByTime(59_999);
			expect(events).toEqual([]);
			jest.advanceTimersByTime(1);
			expect(await opening).toBe("Connection failed");
			jest.advanceTimersByTime(1);
			expect(ScriptedSocket.made).toHaveLength(3);
			// The abandoned socket opens late, and gets no hello.
			ScriptedSocket.made[1]?.open();
			await settle();
			expect(ScriptedSocket.made[1]?.sent).toEqual([]);
			jest.advanceTimersByTime(60_000);
			expect(events).toEqual([timedOut, { ...timedOut, retryInMs: 2 }]);
		});
	});

	test("stop() rejects a start() whose socket reports nothing, and not the next one", async () => {
		await started({ WebSocket: ClosingSocket as unknown as typeof WebSocket });
		const own = connector as ConsoleConnector;
		await own.stop();
		const outcomes: string[] = [];
		const start = (name: string) =>
			own.start().then(
				() => outcomes.push(`${name} started`),
				(error: Error) => outcomes.push(`${name}: ${error.message}`),
			);
		void start("first");
		void own.stop();
		void start("second");
		await settle();
		expect(outcomes).toEqual(["first: Connection failed"]);
		ScriptedSocket.made[2]?.open();
		await settle();
		expect(outcomes).toEqual(["first: Connection failed", "second started"]);
		expect(events).toEqual([]);
	});

	test("an open event from a connection that was stopped does not read the clock", async () => {
		let reads = 0;
		const first = await started({
			clock: () => {
				reads++;
				return new Date();
			},
		});
		await connector?.stop();
		first.open();
		expect(reads).toBe(0);
	});

	describe("an invitation token whose change finishes late", () => {
		/** A connection on which Sharing is running an invitation until `release` is called. */
		async function inviting(overrides: Partial<ConsoleConnectorOptions> = {}) {
			const { key, signingKeys } = await keys();
			let release: () => void = () => undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let called: () => void = () => undefined;
			const running = new Promise<void>((resolve) => {
				called = resolve;
			});
			let executions = 0;
			const execute = async () => {
				executions++;
				called();
				await gate;
				return {
					ok: true,
					code: "APPLIED",
					sharingRevision: "r1",
					invitation: { id: "inv_1", token: "tok_secret" },
				};
			};
			const first = await started({
				signingKeys,
				exportInvitationTokens: true,
				sharing: { forTenant: () => ({ execute }) as never },
				...overrides,
			});
			first.open();
			await settle();
			const invitation = await signedChange(key, {
				kind: "issueInvitation",
				resource: PROJECT,
				recipient: { type: "email", email: "guest@northwind.example" },
				role: "viewer",
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			});
			receive(first, invitation);
			await running;
			return { first, release, invitation, executions: () => executions };
		}
		const applied = { type: "command", name: "sharing.execute", outcome: "applied" };
		/** The connection made last, open and past its hello. */
		async function reopened() {
			const next = ScriptedSocket.made.at(-1) as ScriptedSocket;
			next.open();
			await settle();
			return next;
		}
		/** What the console gets when it delivers `invitation` again on `socket`. */
		async function redelivered(socket: ScriptedSocket, invitation: string) {
			receive(socket, invitation);
			await turns(() => sentTypes(socket).includes("command.result"));
			return socket.sent.find((data) => data.includes('"command.result"')) as string;
		}

		test("is delivered after an ordinary reconnect", async () => {
			const { first, release, invitation } = await inviting();
			first.fail();
			release();
			await settle();
			jest.advanceTimersByTime(1);
			const answer = await redelivered(await reopened(), invitation);
			expect(JSON.parse(answer)).toMatchObject({
				ok: true,
				result: { mutation: { code: "APPLIED" } },
			});
			expect(answer).toContain("tok_secret");
		});

		test.each(["delivered", "disabled", "expired"])(
			"a throwing result send retains the token for a checked redelivery (%s)",
			async (outcome) => {
				let enabled = true;
				const { first, release, invitation, executions } = await inviting({
					isTenantEnabled: () => enabled,
				});
				const send = first.send.bind(first);
				let attempts = 0;
				first.send = (text) => {
					if (JSON.parse(text).type === "command.result" && ++attempts === 1)
						throw new Error("Handoff failed");
					send(text);
				};
				release();
				await turns(() => attempts === 1);
				expect(sentTypes(first)).toEqual(["hello", "command.ack"]);
				if (outcome === "disabled") enabled = false;
				if (outcome === "expired") jest.advanceTimersByTime(30_001);
				const answer = JSON.parse(await redelivered(first, invitation));
				if (outcome === "delivered")
					expect(answer).toMatchObject({
						ok: true,
						result: { mutation: { code: "APPLIED" }, invitation: { token: "tok_secret" } },
					});
				else if (outcome === "disabled")
					expect(answer).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
				else
					expect(answer.result).toEqual({
						mutation: { ok: true, code: "APPLIED", sharingRevision: "r1" },
					});
				// Successful handoff, refusal and expiry all leave only the original receipt.
				enabled = true;
				first.sent.length = 0;
				const receipt = JSON.parse(await redelivered(first, invitation));
				expect(receipt.result).toEqual({
					mutation: { ok: true, code: "APPLIED", sharingRevision: "r1" },
				});
				expect(executions()).toBe(1);
			},
		);

		test("does not pass to a run a disconnected listener started on a terminal close", async () => {
			const { first, release, invitation } = await inviting();
			connector?.events.on("disconnected", () => void connector?.start().catch(() => undefined));
			first.close(4401);
			release();
			await turns(() => events.some((event) => event.type === "command"));
			await settle();
			// The new run's sweep interval and connect timeout, and no token deadline.
			expect(jest.getTimerCount()).toBe(2);
			const answer = await redelivered(await reopened(), invitation);
			expect(JSON.parse(answer)).toMatchObject({
				ok: true,
				result: { mutation: { code: "ALREADY_APPLIED" } },
			});
			expect(answer).not.toContain("tok_secret");
		});

		test("stays kept when a terminal close interrupts its redelivery, until the next start()", async () => {
			let gate: Promise<void> | undefined;
			let asked = 0;
			const { first, release, invitation } = await inviting({
				isTenantEnabled: async () => {
					asked++;
					await gate;
					return true;
				},
			});
			first.fail();
			release();
			await settle();
			jest.advanceTimersByTime(1);
			const second = await reopened();
			let answerGate: () => void = () => undefined;
			gate = new Promise<void>((resolve) => {
				answerGate = resolve;
			});
			asked = 0;
			receive(second, invitation);
			await turns(() => asked === 1);
			second.close(4401);
			answerGate();
			await settle();
			// Sweeping has ended; the token's own deadline is left.
			expect(jest.getTimerCount()).toBe(1);
			expect(sentTypes(second)).toEqual(["hello"]);
			void connector?.start().catch(() => undefined);
			// The new run's sweep interval and connect timeout have taken its place.
			expect(jest.getTimerCount()).toBe(2);
			const answer = await redelivered(await reopened(), invitation);
			expect(answer).not.toContain("tok_secret");
		});

		test("is not kept after stop()", async () => {
			const { release } = await inviting();
			const stopping = connector?.stop();
			release();
			await stopping;
			expect(events).toMatchObject([applied]);
			expect(jest.getTimerCount()).toBe(0);
		});

		test("is not kept after stop() and start()", async () => {
			const { release } = await inviting();
			const stopping = connector?.stop();
			void connector?.start().catch(() => undefined);
			release();
			await stopping;
			expect(events).toMatchObject([applied]);
			// The new run's sweep interval and connect timeout.
			expect(jest.getTimerCount()).toBe(2);
		});

		test("is not sent on the old socket after stop() and start(), though it still reads as open", async () => {
			const { first, release } = await inviting({
				WebSocket: DelayedSocket as unknown as typeof WebSocket,
			});
			const stopping = connector?.stop();
			void connector?.start().catch(() => undefined);
			release();
			await stopping;
			expect(first.readyState).toBe(1);
			expect(sentTypes(first)).toEqual(["hello", "command.ack"]);
			// The new run's sweep interval and connect timeout, and no token deadline.
			expect(jest.getTimerCount()).toBe(2);
		});

		test("is not redelivered on the old socket when the last clock read restarts the connector", async () => {
			let left = Number.POSITIVE_INFINITY;
			const { first, release, invitation } = await inviting({
				WebSocket: DelayedSocket as unknown as typeof WebSocket,
				clock: () => {
					if (--left === 0) restart();
					return new Date();
				},
			});
			first.drop(1006);
			release();
			await settle();
			jest.advanceTimersByTime(1);
			const second = await reopened();
			// The signature check, the duplicate check, the choice of the result, then its delivery.
			left = 4;
			receive(second, invitation);
			await turns(() => left <= 0);
			await settle();
			expect(second.readyState).toBe(1);
			expect(sentTypes(second)).toEqual(["hello"]);
			expect(ScriptedSocket.made).toHaveLength(3);
			expect(jest.getTimerCount()).toBe(2);
		});

		test("is not kept after a terminal close", async () => {
			const { first, release } = await inviting();
			first.close(4401);
			release();
			await settle();
			expect(events.at(-1)).toMatchObject(applied);
			expect(jest.getTimerCount()).toBe(0);
		});

		test("is not kept when any clock read after Sharing answered stops the connector", async () => {
			let reached = 0;
			for (let nth = 1; ; nth++) {
				let left = Number.POSITIVE_INFINITY;
				const { first, release } = await inviting({
					clock: () => {
						if (--left === 0) stop();
						return new Date();
					},
				});
				first.fail();
				left = nth;
				release();
				await settle();
				const stoppedByClock = left <= 0;
				await connector?.stop();
				expect([nth, jest.getTimerCount()]).toEqual([nth, 0]);
				jest.useRealTimers();
				if (!stoppedByClock) break;
				reached = nth;
			}
			// Completion, the release check and the token's own deadline each read it.
			expect(reached).toBeGreaterThanOrEqual(3);
		});
	});

	/**
	 * Every flow is driven once with each host call recorded, and that trace must equal its `calls`.
	 * Each entry is then interrupted in every way the host or the console can: a host call added
	 * later fails the trace until it is listed, and listing it creates its cases.
	 */
	describe("interrupted at every host call", () => {
		const SYNCHRONOUS = /^(clock|random|compile|toEvent|forTenant|event )/;
		type Interruption = "stop" | "restart" | "replaced" | "terminal" | "closing";
		/** What an interruption itself reports, and how many connections it leaves. */
		const OUTCOME: Record<Interruption, { events: ConsoleConnectorEvent["type"][]; live: number }> =
			{
				stop: { events: [], live: 0 },
				restart: { events: [], live: 1 },
				replaced: { events: ["disconnected"], live: 1 },
				terminal: { events: ["disconnected", "halted"], live: 0 },
				closing: { events: [], live: 0 },
			};

		let signer: Promise<Awaited<ReturnType<typeof keys>>> | undefined;
		/** Signature checks under way: the only work here that is not a microtask or a fake timer. */
		let checking = 0;
		const spies: { mockRestore(): void }[] = [];
		beforeEach(() => {
			checking = 0;
			for (const name of ["importKey", "verify"] as const) {
				const real = crypto.subtle[name].bind(crypto.subtle) as (...args: unknown[]) => unknown;
				const spy = spyOn(crypto.subtle, name) as unknown as {
					mockImplementation(fn: (...args: unknown[]) => unknown): void;
					mockRestore(): void;
				};
				spy.mockImplementation(async (...args) => {
					checking++;
					try {
						return await real(...args);
					} finally {
						checking--;
					}
				});
				spies.push(spy);
			}
		});
		afterEach(() => {
			for (const spy of spies.splice(0)) spy.mockRestore();
		});
		/** Runs until nothing is left to do but wait for the console, the host or a long timer. */
		async function drain() {
			for (let ms = 0; ms < 5; ms++) {
				await settle();
				while (checking > 0) {
					await new Promise<void>((resolve) => setImmediate(resolve));
					await settle();
				}
				jest.advanceTimersByTime(1);
			}
			await settle();
		}

		type Host = Awaited<ReturnType<typeof hosted>>;
		/** A connector all of whose host callbacks are recorded, connecting on `socketClass`. */
		async function hosted(socketClass: typeof ScriptedSocket) {
			const { key, signingKeys } = await (signer ??= keys());
			const calls: string[] = [];
			const control = {
				/** Whether calls are recorded: not while a flow is prepared. */
				recording: () => false,
				index: -1,
				act: (): void | Promise<void> => undefined,
				/** Sharing's answer waits for it. */
				answer: Promise.resolve(),
				rows: [] as unknown[],
			};
			const call = (name: string) => {
				if (!control.recording()) return undefined;
				calls.push(name);
				if (calls.length - 1 !== control.index) return undefined;
				control.index = -1;
				return control.act();
			};
			/** Every method of a host object, recorded under its name. */
			const recorded = <T extends object>(object: T, prefix = ""): T =>
				Object.fromEntries(
					Object.entries(object).map(([name, method]) => [
						name,
						typeof method !== "function"
							? method
							: async (...args: unknown[]) => {
									await call(prefix + (name === "read" ? `read ${String(args[0])}` : name));
									return (method as (...args: unknown[]) => unknown)(...args);
								},
					]),
				) as T;
			const document = { format: "rolebook.guardrails/1", policies: [] };
			const stored: Record<string, string> = {
				policy: JSON.stringify({ number: 3, hash: "a".repeat(64), digest: "d1" }),
				[GUARDRAILS_KEY]: storedGuardrails({
					number: 1,
					hash: guardrailsHash(document),
					document,
				} as never),
			};
			const roles = JSON.stringify({ revision: 2, hash: "b".repeat(64), sharingRevision: "r1" });
			const state: ConnectorStateStore = recorded({
				...createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
				read: async (name: string) => stored[name],
				list: async () =>
					[
						[`tenantRoles/${TENANT}`, roles],
						["tenantRoles/tnt_two", roles],
					] as const,
			});
			await started({
				signingKeys,
				WebSocket: socketClass as unknown as typeof WebSocket,
				state,
				exportInvitationTokens: true,
				enableDecisionEvents: true,
				clock: () => {
					void call("clock");
					return new Date();
				},
				random: () => {
					void call("random");
					return 0.001;
				},
				authorizeAdministration: async () => {
					await call("authorizeAdministration");
					return true;
				},
				isTenantEnabled: async (tenantId) => {
					await call(`isTenantEnabled ${tenantId}`);
					return true;
				},
				guardrails: createConsoleGuardrails({
					state,
					compile: () => {
						void call("compile");
						return {};
					},
				}),
				sharing: {
					forTenant: () => {
						void call("forTenant");
						return recorded({
							execute: async () => {
								await control.answer;
								return {
									ok: true,
									code: "APPLIED",
									sharingRevision: "r1",
									invitation: { id: "inv_1", token: "tok_secret" },
								};
							},
						});
					},
					...recorded({ refresh: async () => ({ digest: "d1" }) }),
					customRoles: recorded(
						{ list: async () => ({ ok: true, revision: "r1", roles: [] }) },
						"customRoles.",
					),
				} as never,
				audit: {
					outbox: recorded(
						{
							claim: async () => control.rows.splice(0),
							acknowledge: async () => true,
							retry: async () => true,
							quarantine: async () => true,
						},
						"outbox.",
					) as never,
					toEvent: (event) => {
						void call("toEvent");
						return {
							id: event.eventId,
							tenantId: TENANT,
							resourceType: PROJECT.type,
							resourceId: PROJECT.id,
							actor: PRIYA,
							action: "member.granted",
							occurredAt: "2026-01-01T00:00:00.000Z",
						};
					},
				},
			});
			for (const type of [
				"connected",
				"disconnected",
				"halted",
				"command",
				"audit",
				"frame_rejected",
			] as const)
				connector?.events.on(type, () => void call(`event ${type}`));
			return {
				calls,
				control,
				key,
				/** The connection made last. */
				get socket() {
					return ScriptedSocket.made.at(-1) as ScriptedSocket;
				},
				/** The last frame of `type` sent on it. */
				frame(type: string) {
					const sent = this.socket.sent.map((data) => JSON.parse(data) as Record<string, unknown>);
					return sent.findLast((frame) => frame["type"] === type) as Record<string, unknown>;
				},
			};
		}

		async function connected(host: Host, primary = false) {
			host.socket.open();
			await drain();
			accepted(host.socket, primary, true);
			await drain();
			expect(sentTypes(host.socket)).toEqual(["hello"]);
		}
		const answer = (host: Host, type: string, batch: string) =>
			receive(
				host.socket,
				JSON.stringify({ type, v: 1, batchId: host.frame(batch)["batchId"] as string }),
			);

		interface Flow {
			/** Brings the connector to where the flow begins. */
			prepare(host: Host): Promise<unknown>;
			/** What the console or the clock does, one after another, until an interruption. */
			readonly steps: readonly ((host: Host) => unknown)[];
			/** Until when calls belong to the flow; to its end by default. */
			recording?(host: Host): boolean;
			/** Every host call of the flow, in order. */
			readonly calls: readonly string[];
			/** Shows that the flow did what its name says. */
			check(host: Host): unknown;
			/**
			 * Host calls that still follow an interruption, by interruption and call. `undefined`
			 * where the connector promises that none does.
			 */
			readonly gaps?: Readonly<Record<string, readonly string[]>>;
		}
		/** The same further calls after each kind of interruption at one call. */
		const everyWay = (at: number, further: readonly string[]) =>
			Object.fromEntries(Object.keys(OUTCOME).map((how) => [`${how} at ${at}`, further]));
		let change = "";
		let delivery: Promise<string> = Promise.resolve("");
		const FLOWS: Record<string, Flow> = {
			"a connection, its hello and its acceptance": {
				prepare: async () => undefined,
				steps: [(host) => host.socket.open(), (host) => accepted(host.socket)],
				calls: [
					"clock",
					"read policy",
					"highestCommittedSeq",
					"read guardrails",
					"compile",
					"refresh",
					"list",
					`isTenantEnabled ${TENANT}`,
					"customRoles.list",
					"isTenantEnabled tnt_two",
					"customRoles.list",
					`isTenantEnabled ${TENANT}`,
					"isTenantEnabled tnt_two",
					"clock",
					"clock",
					"sweep",
					"event connected",
				],
				check: (host) =>
					expect(host.frame("hello")).toMatchObject({
						activePolicy: { number: 3, hash: "a".repeat(64) },
						activeGuardrails: { number: 1 },
						highestAppliedSeq: 0,
						tenantRoles: { [TENANT]: { revision: 2 }, tnt_two: { revision: 2 } },
					}),
			},
			"a command up to its acknowledgement": {
				prepare: async (host) => {
					await connected(host);
					change = await signedChange(host.key);
				},
				steps: [(host) => receive(host.socket, change)],
				recording: (host) => !sentTypes(host.socket).includes("command.ack"),
				calls: ["clock", "clock"],
				check: (host) => expect(sentTypes(host.socket)).toContain("command.ack"),
			},
			"the redelivery of a kept token": {
				prepare: async (host) => {
					await connected(host);
					change = await signedChange(host.key, {
						kind: "issueInvitation",
						resource: PROJECT,
						recipient: { type: "email", email: "guest@northwind.example" },
						role: "viewer",
						expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
					});
					let release: () => void = () => undefined;
					host.control.answer = new Promise<void>((resolve) => {
						release = resolve;
					});
					receive(host.socket, change);
					await drain();
					expect(sentTypes(host.socket)).toEqual(["hello", "command.ack"]);
					host.socket.drop(1006);
					release();
					await drain();
					await connected(host);
				},
				steps: [(host) => receive(host.socket, change)],
				calls: ["clock", "clock", `isTenantEnabled ${TENANT}`, "clock", "clock"],
				check: (host) =>
					expect(JSON.stringify(host.frame("command.result"))).toContain("tok_secret"),
				// The last read finds the token still valid, then the result is not sent and not kept.
				gaps: { "stop at 5": ["clock"], "restart at 5": ["clock"] },
			},
			"a decision delivery of two batches": {
				prepare: (host) => connected(host, true),
				steps: [
					() => {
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
						});
						delivery = (connector as ConsoleConnector)
							.sendDecisionEvents(
								TENANT,
								Array.from({ length: 501 }, () => event),
							)
							.then(
								() => "delivered",
								() => "refused",
							);
					},
					(host) => answer(host, "decision.ack", "decision.batch"),
					(host) => answer(host, "decision.ack", "decision.batch"),
				],
				calls: [`isTenantEnabled ${TENANT}`, `isTenantEnabled ${TENANT}`],
				check: (host) => {
					expect(sentTypes(host.socket)).toEqual(["hello", "decision.batch", "decision.batch"]);
					return expect(delivery).resolves.toBe("delivered");
				},
				gaps: {},
			},
			"an audit claim, its batch and its acknowledgement": {
				prepare: async (host) => {
					await connected(host);
					host.control.rows.push({
						eventId: "evt_1",
						kind: "console.member.granted",
						payload: {},
						deliveryToken: { environmentId: ENVIRONMENT, eventId: "evt_1", generation: "1" },
					});
				},
				steps: [
					(host) => receive(host.socket, JSON.stringify({ type: "primary", v: 1, primary: true })),
					(host) => answer(host, "audit.ack", "audit.batch"),
				],
				calls: [
					"outbox.claim",
					"toEvent",
					`isTenantEnabled ${TENANT}`,
					`isTenantEnabled ${TENANT}`,
					"event audit",
					"outbox.acknowledge",
					"outbox.claim",
				],
				check: () => expect(events.at(-1)).toEqual({ type: "audit", sent: 1, acknowledged: true }),
				gaps: {
					// A claim in flight is still mapped and its tenant asked about; nothing is sent.
					...everyWay(1, ["toEvent", `isTenantEnabled ${TENANT}`, `isTenantEnabled ${TENANT}`]),
					"stop at 2": [`isTenantEnabled ${TENANT}`, `isTenantEnabled ${TENANT}`],
					"restart at 2": [`isTenantEnabled ${TENANT}`, `isTenantEnabled ${TENANT}`],
					...everyWay(3, [`isTenantEnabled ${TENANT}`]),
					// The console has acknowledged the batch, so its rows are still settled.
					"stop at 5": ["outbox.acknowledge"],
					"restart at 5": ["outbox.acknowledge"],
					// The stream pauses at the `close` event, not when the connection begins to close.
					"closing at 6": ["outbox.claim"],
				},
			},
			"a close and its reconnect": {
				prepare: (host) => connected(host),
				steps: [(host) => host.socket.drop(1006)],
				calls: ["clock", "random", "event disconnected"],
				check: () => expect(connecting()).toBe(1),
			},
			"a sweep": {
				prepare: (host) => connected(host),
				steps: [() => jest.advanceTimersByTime(10_000)],
				calls: ["clock", "sweep"],
				check: () => undefined,
			},
		};

		for (const [title, flow] of Object.entries(FLOWS))
			describe(title, () => {
				async function prepared(socketClass: typeof ScriptedSocket) {
					const host = await hosted(socketClass);
					await flow.prepare(host);
					host.control.recording = () => flow.recording?.(host) ?? true;
					events.length = 0;
					return host;
				}

				test("makes the listed host calls", async () => {
					const host = await prepared(ScriptedSocket);
					for (const step of flow.steps) {
						step(host);
						await drain();
					}
					expect(host.calls).toEqual([...flow.calls]);
					await flow.check(host);
				});

				async function interrupted(
					how: Interruption,
					index: number,
					socketClass: typeof ScriptedSocket,
				) {
					const host = await prepared(socketClass);
					const socket = host.socket;
					let before: { sent: number; events: number } | undefined;
					const mark = () => {
						before = { sent: socket.sent.length, events: events.length };
					};
					let release: () => void = () => undefined;
					const held = new Promise<void>((resolve) => {
						release = resolve;
					});
					host.control.index = index;
					host.control.act = () => {
						mark();
						if (how === "stop") return stop();
						if (how === "restart") return restart();
						return held;
					};
					try {
						for (const step of flow.steps) {
							step(host);
							await drain();
							if (before) break;
						}
						expect(before).toBeDefined();
						if (how === "stop" || how === "restart") host.calls.splice(0, index + 1);
						else {
							mark();
							if (how === "closing") socket.readyState = 2;
							else socket.drop(how === "terminal" ? 4401 : 1006);
							// The close makes its own host calls, and a reconnect follows, while the call is held.
							await drain();
							host.calls.length = 0;
						}
					} finally {
						release();
					}
					await drain();
					const later = ScriptedSocket.made.slice(ScriptedSocket.made.indexOf(socket) + 1);
					expect({
						sent: socket.sent.slice(before?.sent),
						events: events.slice(before?.events).map((event) => event.type),
						live: ScriptedSocket.made.filter(
							(made) => !made.closed && !made.ended && made.readyState < 2,
						).length,
						closedLater: later.filter((made) => made.closed).length,
						further: host.calls,
					}).toEqual({
						sent: [],
						...OUTCOME[how],
						closedLater: 0,
						further: [...(flow.gaps?.[`${how} at ${index + 1}`] ?? [])],
					});
					if (how === "stop") expect(jest.getTimerCount()).toBe(0);
				}

				for (const [index, name] of flow.calls.entries())
					for (const how of Object.keys(OUTCOME) as Interruption[]) {
						if (how !== "stop" && how !== "restart" && SYNCHRONOUS.test(name)) continue;
						// A socket that reads as open does not begin to close.
						for (const socketClass of how === "closing"
							? [ClosingSocket]
							: [ScriptedSocket, DelayedSocket])
							test(`${how} at ${index + 1} (${name}), ${socketClass.name}`, () =>
								interrupted(how, index, socketClass));
					}
			});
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
		const { signEnvelope } = await import("@rolebook/console-protocol");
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

describe("decision frames", () => {
	const decision = (note?: string) =>
		createDecisionEvent({
			surface: "core",
			tenantId: TENANT,
			operation: "project:read",
			evaluatedAt: 1,
			actor: PRIYA,
			resource: PROJECT,
			guarantee: "best-effort",
			code: "ALLOWED",
			outcome: "allowed",
			...(note === undefined ? {} : { allowlistedAttributes: { note } }),
		});
	type Sent = ReturnType<typeof decision>;
	const receive = (socket: ScriptedSocket, frame: Record<string, unknown>) =>
		socket.dispatchEvent(
			Object.assign(new Event("message"), { data: JSON.stringify({ v: 1, ...frame }) }),
		);
	const batches = (socket: ScriptedSocket) =>
		socket.sent.filter((text) => text.startsWith('{"type":"decision.batch"'));
	const batchId = (text: string | undefined) =>
		(JSON.parse(text as string) as { batchId: string }).batchId;

	/** A connector the console accepted as primary, with decision events negotiated. */
	async function delivering(
		overrides: Partial<ConsoleConnectorOptions> = {},
		socketClass: typeof ScriptedSocket = ScriptedSocket,
	) {
		ScriptedSocket.made.length = 0;
		const { signingKeys } = await keys();
		const own = createConsoleConnector(
			base(signingKeys, {
				WebSocket: socketClass as unknown as typeof WebSocket,
				enableDecisionEvents: true,
				...overrides,
			}),
		);
		connector = own;
		let connected = false;
		own.events.on("connected", () => {
			connected = true;
		});
		const opened = own.start();
		const socket = ScriptedSocket.made[0] as ScriptedSocket;
		socket.open();
		await opened;
		await until(() => socket.sent.length > 0);
		receive(socket, {
			type: "hello.ok",
			sessionId: "ses_1",
			serverTime: new Date().toISOString(),
			heartbeatMs: 20_000,
			primary: true,
			desiredPolicy: null,
			signingKeys: [],
			decisionEvents: true,
		});
		await until(() => connected);
		return { own, socket };
	}

	/** Delivers `events`, acknowledging every batch, and returns the frames sent. */
	async function delivered(
		{ own, socket }: Awaited<ReturnType<typeof delivering>>,
		events: readonly Sent[],
		dropped?: number,
	) {
		const before = batches(socket).length;
		let settled = false;
		const delivery = own.sendDecisionEvents(TENANT, events, dropped).finally(() => {
			settled = true;
		});
		delivery.catch(() => undefined);
		let answered = before;
		await until(() => {
			const sent = batches(socket);
			if (sent.length > answered)
				receive(socket, { type: "decision.ack", batchId: batchId(sent[answered++]) });
			return settled;
		});
		await delivery;
		return batches(socket).slice(before);
	}

	/** How a delivery ends. Bun's `rejects` would block the test until then. */
	const outcome = (delivery: Promise<void>) =>
		delivery.then(
			() => "delivered",
			(error: Error) => error.message,
		);

	/** Counts serializations of a decision batch that holds events, while `work` runs. */
	async function serializations(work: () => Promise<unknown>) {
		const original = JSON.stringify;
		let count = 0;
		const stringify = spyOn(JSON, "stringify").mockImplementation(((
			...args: Parameters<typeof original>
		) => {
			// Read as the call is made: the connector fills the same frame's `events` later.
			const frame = args[0] as { type?: unknown; events?: unknown[] } | null | undefined;
			if (frame?.type === "decision.batch" && (frame.events?.length ?? 0) > 0) count++;
			return original(...args);
		}) as typeof original);
		try {
			await work();
			return count;
		} finally {
			stringify.mockRestore();
		}
	}

	const large = "z".repeat(7_800);
	for (const [name, note, count, frames] of [
		["500 events", undefined, 1_500, 3],
		["nearly 1 MiB", large, 360, 3],
	] as const)
		test(`a frame of ${name} is serialized once`, async () => {
			const session = await delivering();
			const events = Array.from({ length: count }, () => decision(note));
			let sent: string[] = [];
			const serialized = await serializations(async () => {
				sent = await delivered(session, events);
			});
			expect(sent).toHaveLength(frames);
			const [first] = sent as [string];
			if (note === undefined) expect(JSON.parse(first).events).toHaveLength(500);
			else expect(Buffer.byteLength(first)).toBeGreaterThan(MAX_FRAME_BYTES - 10_000);
			expect(serialized).toBe(frames);
		});

	for (const [name, note, sizes] of [
		["at 500 events", undefined, [500, 500, 201]],
		["at the byte bound", large, undefined],
		[
			"at the byte bound, with escaped and multibyte text",
			'"\\\n\u0001\u2028\ud800é漢😀'.repeat(250),
			undefined,
		],
	] as const)
		test(`frames split ${name} and carry exactly the events given`, async () => {
			const session = await delivering();
			const events = Array.from({ length: sizes ? 1_201 : 400 }, () => decision(note));
			const wire = events.map((event) => DecisionEventWire.parse(event));
			let ids = 0;
			const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
			const uuid = spyOn(crypto, "randomUUID").mockImplementation(
				() => id(ids++) as ReturnType<typeof crypto.randomUUID>,
			);
			let sent: string[];
			try {
				sent = await delivered(session, events, 7);
			} finally {
				uuid.mockRestore();
			}
			const frame = (index: number, from: number, to: number) =>
				JSON.stringify({
					type: "decision.batch",
					v: 1,
					batchId: id(index),
					tenantId: TENANT,
					events: wire.slice(from, to),
					droppedSinceLastBatch: index === 0 ? 7 : 0,
				});
			let from = 0;
			for (const [index, text] of sent.entries()) {
				const to = from + (JSON.parse(text) as { events: unknown[] }).events.length;
				// Compared as a boolean: a difference would print a megabyte of text.
				expect(text === frame(index, from, to)).toBe(true);
				expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
				if (sizes) expect(to - from).toBe(sizes[index] as number);
				else if (to < wire.length)
					// One more event would not have fitted.
					expect(Buffer.byteLength(frame(index, from, to + 1))).toBeGreaterThan(MAX_FRAME_BYTES);
				from = to;
			}
			expect(from).toBe(wire.length);
			expect(sent.length).toBeGreaterThan(1);
		});

	test("an invalid last event refuses the delivery before anything is serialized or sent", async () => {
		const { own, socket } = await delivering();
		const events = Array.from({ length: 600 }, () => decision());
		for (const bad of [
			{ ...decision(), tenantId: "other" },
			{ ...decision(), evaluatedAt: -1 },
		])
			expect(
				await serializations(async () => {
					await expect(own.sendDecisionEvents(TENANT, [...events, bad])).rejects.toThrow();
				}),
			).toBe(0);
		expect(batches(socket)).toEqual([]);
	});

	/** Holds the tenant check of the batch numbered `at` until the test answers it. */
	function heldCheck(at: number) {
		const asked = Promise.withResolvers<true>();
		const answer = Promise.withResolvers<boolean>();
		let checks = 0;
		return {
			asked: asked.promise,
			answer: answer.resolve,
			isTenantEnabled: () => {
				if (++checks !== at) return true;
				asked.resolve(true);
				return answer.promise;
			},
		};
	}

	for (const [name, change, enabled] of [
		["the tenant is disabled", () => undefined, false],
		[
			"the console makes another connection primary",
			(socket: ScriptedSocket) => receive(socket, { type: "primary", primary: false }),
			true,
		],
		["the connection ends", (socket: ScriptedSocket) => socket.drop(1006), true],
		[
			"the connection starts closing",
			(socket: ScriptedSocket) => {
				socket.readyState = 2;
			},
			true,
		],
	] as const)
		test(`a batch is not sent when ${name} during its tenant check`, async () => {
			const check = heldCheck(2);
			const { own, socket } = await delivering({ isTenantEnabled: check.isTenantEnabled });
			const events = Array.from({ length: 501 }, () => decision());
			const refused = outcome(own.sendDecisionEvents(TENANT, events));
			await until(() => batches(socket).length === 1);
			receive(socket, { type: "decision.ack", batchId: batchId(batches(socket)[0]) });
			await check.asked;
			change(socket);
			check.answer(enabled);
			expect(await refused).toBe("Decision delivery unavailable");
			expect(batches(socket)).toHaveLength(1);
		});

	test("changing an event during the tenant check does not change what is sent", async () => {
		const check = heldCheck(1);
		const { own, socket } = await delivering({ isTenantEnabled: check.isTenantEnabled });
		const event = { ...decision(), allowlistedAttributes: { note: "before" } };
		const delivery = own.sendDecisionEvents(TENANT, [event]);
		await check.asked;
		event.allowlistedAttributes.note = "after";
		check.answer(true);
		await until(() => batches(socket).length === 1);
		const [text] = batches(socket) as [string];
		expect(JSON.parse(text).events).toMatchObject([{ allowlistedAttributes: { note: "before" } }]);
		receive(socket, { type: "decision.ack", batchId: batchId(text) });
		await delivery;
	});

	test("a refused, unanswered or failed batch ends its delivery and leaves the next one working", async () => {
		let failing = false;
		class FailingSocket extends ScriptedSocket {
			override send(data: string) {
				if (failing) throw new Error("socket failure");
				super.send(data);
			}
		}
		const session = await delivering({ commandTimeoutMs: 200 }, FailingSocket);
		const { own, socket } = session;
		const events = Array.from({ length: 501 }, () => decision());

		const refused = outcome(own.sendDecisionEvents(TENANT, events));
		await expect(own.sendDecisionEvents(TENANT, events)).rejects.toThrow("unavailable");
		await until(() => batches(socket).length === 1);
		const first = batchId(batches(socket)[0]);
		receive(socket, { type: "decision.nack", batchId: first, reason: "not_primary" });
		expect(await refused).toBe("not_primary");
		expect(batches(socket)).toHaveLength(1);

		await expect(own.sendDecisionEvents(TENANT, events)).rejects.toThrow("timed out");
		expect(batches(socket)).toHaveLength(2);

		failing = true;
		await expect(own.sendDecisionEvents(TENANT, events)).rejects.toThrow(
			"Decision delivery failed",
		);
		failing = false;
		expect(batches(socket)).toHaveLength(2);

		// Late answers to the ended batches settle nothing.
		for (const text of batches(socket))
			receive(socket, { type: "decision.ack", batchId: batchId(text) });
		expect(await delivered(session, events)).toHaveLength(2);
	});
});
