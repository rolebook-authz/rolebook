/**
 * Consoles that stop answering, over a real TCP connection: one completes the WebSocket upgrade and
 * one never does, and neither sends anything or answers a close. Runtimes differ in what their
 * WebSocket then reports, so silent-console.test.ts runs these cases on Bun and
 * silent-console.node.mjs on Node, which strips the types itself.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { keyIdFor } from "@rolebook/console-protocol";
import type * as Connector from "../src/index.js";

type Api = Pick<typeof Connector, "createConsoleConnector" | "createMemoryConnectorStateStore">;

const IDLE_MS = 1_000;
/** Well under the default 60-second timeout, so only the behaviour under test can meet it. */
const PROMPT_MS = 5_000;

async function within<T>(work: Promise<T>, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Too late: ${what}`)), PROMPT_MS);
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function silentConsole(upgrades: boolean) {
	const sockets: Socket[] = [];
	const waiting: { count: number; resolve: () => void }[] = [];
	let askedFor: () => void = () => undefined;
	const asked = new Promise<void>((resolve) => {
		askedFor = resolve;
	});
	const server = createServer((socket) => {
		sockets.push(socket);
		for (const waiter of waiting) if (sockets.length >= waiter.count) waiter.resolve();
		socket.on("error", () => undefined);
		let request = "";
		let answered = false;
		socket.on("data", (chunk) => {
			if (answered) return;
			request += chunk.toString("latin1");
			if (!request.includes("\r\n\r\n")) return;
			answered = true;
			askedFor();
			if (!upgrades) return;
			const key = /sec-websocket-key: (.*)\r\n/i.exec(request)?.[1];
			const accept = createHash("sha1")
				.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
		connections: () => sockets.length,
		/** Resolves once a whole upgrade request was received. */
		asked,
		/** Resolves once `count` TCP connections were accepted. */
		connected: (count: number) =>
			sockets.length >= count
				? Promise.resolve()
				: new Promise<void>((resolve) => waiting.push({ count, resolve })),
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

function connect(api: Api, url: string, idleTimeoutMs?: number) {
	const publicKey = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
	const connector = api.createConsoleConnector({
		url,
		environmentId: "env_test",
		serviceKey: "test_key",
		signingKeys: [{ kid: keyIdFor(publicKey), publicKey }],
		sharing: { forTenant: () => ({}) as never },
		consolePrincipal: { type: "service", id: "rolebook-console" },
		isTenantEnabled: () => true,
		schema: {
			app: { name: "Fixture" },
			policySource: "code",
			tenantLabel: { singular: "Workspace", plural: "Workspaces" },
			policyResources: {},
			resourceTypes: [],
			subjectTypes: [],
			facts: [],
		},
		state: api.createMemoryConnectorStateStore({ environmentId: "env_test" }),
		random: () => 0,
		...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
	});
	const codes: number[] = [];
	connector.events.on("disconnected", (event) => codes.push(event.code));
	return { connector, codes };
}

const settled = (work: Promise<void>) =>
	work.then(
		() => "started",
		(error: Error) => error.message,
	);

export const cases: Readonly<Record<string, (api: Api) => Promise<void>>> = {
	async "a console that goes silent after the upgrade is reconnected to, again and again"(api) {
		const server = await silentConsole(true);
		const { connector, codes } = connect(api, server.url, IDLE_MS);
		try {
			await within(connector.start(), "start() resolves");
			await within(server.connected(3), "a third connection");
			assert.deepEqual(codes, [4408, 4408]);
		} finally {
			await within(connector.stop(), "stop() resolves");
			await server.close();
		}
	},
	async "a console that never answers the upgrade fails start() and is retried"(api) {
		const server = await silentConsole(false);
		const { connector, codes } = connect(api, server.url, IDLE_MS);
		try {
			assert.equal(await within(settled(connector.start()), "start()"), "Connection failed");
			await within(server.connected(2), "a second connection");
			assert.deepEqual(codes, [4408]);
		} finally {
			await within(connector.stop(), "stop() resolves");
			await server.close();
		}
	},
	async "stop() rejects a start() still waiting for the upgrade"(api) {
		const server = await silentConsole(false);
		const { connector, codes } = connect(api, server.url);
		try {
			let outcome = "waiting";
			void settled(connector.start()).then((ended) => {
				outcome = ended;
			});
			await within(server.asked, "an upgrade request");
			await within(connector.stop(), "stop() resolves");
			// Already rejected, not once the runtime reports the socket's end, if it ever does.
			assert.equal(outcome, "Connection failed");
			assert.deepEqual(codes, []);
			assert.equal(server.connections(), 1);
		} finally {
			await connector.stop();
			await server.close();
		}
	},
};
