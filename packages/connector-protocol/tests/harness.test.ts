import { expect, test } from "bun:test";
import { generateSigningKeyPair, verifyEnvelope } from "../src/signing.js";
import { FakeCloud } from "../src/testing/fake-cloud.js";
import { FakeConnector } from "../src/testing/fake-connector.js";
import { commandExamples, guardedHello, hello } from "./examples.js";

test("fake cloud and connector exchange signed commands and byte-identical resends", async () => {
	const signingKey = await generateSigningKeyPair();
	const cloud = new FakeCloud().start({
		port: 0,
		environmentId: "env_test",
		serviceKey: "test_key",
		signingKey,
	});
	const connector = new FakeConnector();
	try {
		await connector.start({
			url: cloud.url,
			hello: { ...hello, clock: new Date().toISOString() },
			onCommand: (frame, peer) => {
				peer.send({ type: "command.ack", v: 1, envelopeId: frame.id });
				peer.send({
					type: "command.result",
					v: 1,
					envelopeId: frame.id,
					ok: true,
					result: { items: [], nextCursor: null },
				});
			},
		});
		expect(await cloud.nextFrame("hello")).toMatchObject({ instanceId: hello.instanceId });
		expect(await connector.nextFrame("hello.ok")).toMatchObject({ primary: true });
		const envelope = await cloud.signAndSend(
			"directory.listCustomers",
			commandExamples["directory.listCustomers"].params,
		);
		expect(
			await verifyEnvelope(envelope, [signingKey], { environmentId: "env_test", now: new Date() }),
		).toEqual({ ok: true });
		expect(await cloud.nextFrame("command.ack")).toMatchObject({ envelopeId: envelope.id });
		expect(await cloud.nextFrame("command.result")).toMatchObject({ ok: true });
		await connector.nextFrame("command");
		cloud.resend(envelope.id);
		await connector.nextFrame("command");
		const commands = connector.received.filter((bytes) => JSON.parse(bytes).type === "command");
		expect(commands).toHaveLength(2);
		expect(commands[0]).toBe(commands[1]);
		cloud.send({ type: "ping", v: 1, nonce: "probe" });
		expect(await cloud.nextFrame("pong")).toMatchObject({ nonce: "probe" });
	} finally {
		connector.stop();
		await cloud.stop();
	}
});

test("the fake cloud names desired guardrails only to a connector that offers them", async () => {
	const cloud = new FakeCloud().start({
		port: 0,
		environmentId: "env_test",
		serviceKey: "test_key",
		signingKey: await generateSigningKeyPair(),
	});
	const plain = new FakeConnector();
	const guarded = new FakeConnector();
	try {
		await plain.start({ url: cloud.url, hello: { ...hello, clock: new Date().toISOString() } });
		expect(await plain.nextFrame("hello.ok")).not.toHaveProperty("desiredGuardrails");
		await guarded.start({
			url: cloud.url,
			hello: { ...guardedHello, clock: new Date().toISOString() },
		});
		expect(await guarded.nextFrame("hello.ok")).toMatchObject({ desiredGuardrails: null });
	} finally {
		plain.stop();
		guarded.stop();
		await cloud.stop();
	}
});
test("the fake cloud answers a hello on the connection that sent it, with its own session", async () => {
	const cloud = new FakeCloud().start({
		port: 0,
		environmentId: "env_test",
		serviceKey: "test_key",
		signingKey: await generateSigningKeyPair(),
	});
	const open = (url: string) =>
		new Promise<{ socket: WebSocket; frames: string[]; next: () => Promise<string> }>(
			(resolve, reject) => {
				const socket = new WebSocket(url);
				const frames: string[] = [];
				const waiting: ((frame: string) => void)[] = [];
				socket.addEventListener("message", (event) => {
					frames.push(String(event.data));
					waiting.shift()?.(String(event.data));
				});
				const next = () =>
					new Promise<string>((received, late) => {
						waiting.push(received);
						setTimeout(() => late(new Error("No frame")), 1000);
					});
				socket.addEventListener("open", () => resolve({ socket, frames, next }), { once: true });
				socket.addEventListener("error", () => reject(new Error("WebSocket failed")), {
					once: true,
				});
			},
		);
	// Both connections are open before either says hello; the later one is the cloud's latest.
	const first = await open(cloud.url);
	const second = await open(cloud.url);
	try {
		const answered = first.next();
		first.socket.send(JSON.stringify({ ...guardedHello, clock: new Date().toISOString() }));
		const ok = JSON.parse(await answered);
		expect(ok).toMatchObject({ type: "hello.ok", sessionId: "csn_test_1" });
		// The answer reached the first connection, so one sent to the second would have too.
		expect(second.frames).toEqual([]);
		const other = second.next();
		second.socket.send(JSON.stringify({ ...hello, clock: new Date().toISOString() }));
		expect(JSON.parse(await other)).toMatchObject({ type: "hello.ok", sessionId: "csn_test_2" });
		expect(first.frames).toHaveLength(1);
	} finally {
		first.socket.close();
		second.socket.close();
		await cloud.stop();
	}
});
