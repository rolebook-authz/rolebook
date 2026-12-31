// Runs the listener on Node.js, the container image's runtime, whose HTTP server treats pipelined
// requests and unread answers differently from Bun's. `s15-server-node.test.ts` bundles this file
// from source, runs `node <bundle> <scenario>` and asserts on the one JSON line it prints.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import type { DecisionService } from "../../../src/index.js";
import { createJwksCredentialVerifier } from "../../../src/jwks.js";
import { createDecisionServer, runDecisionServer } from "../../../src/server/index.js";
import {
	ALICE_TOKEN,
	checkPath,
	deferred,
	documentObject,
	envelope,
	FakeClock,
	fakeVerifier,
	MEDIA,
	p1,
	POLICY_BYTES,
	PROFILE,
	setup,
	sleep,
} from "../../helpers.js";
import { exchange, http1, RawClient } from "../../s15-server-wire.js";

const TLS_DIR = process.env["ROLEBOOK_TEST_TLS_DIR"] as string;
const tlsFile = (name: string) => join(TLS_DIR, name);
const pem = (name: string) => readFileSync(tlsFile(name), "utf8");

const BODY = JSON.stringify(envelope());
const check = (token: string, extra: readonly (readonly [string, string])[] = []) =>
	http1(
		"POST",
		checkPath(),
		[
			["Host", "localhost"],
			["Content-Type", MEDIA],
			["Content-Length", String(Buffer.byteLength(BODY))],
			["Authorization", token],
			...extra,
		],
		BODY,
	);

async function slotsInUse(port: number): Promise<number> {
	const { body } = await exchange(port, http1("GET", "/metrics", [["Host", "a"]]));
	return Number(/^rolebook_decision_server_in_flight_requests (\d+)$/m.exec(body)?.[1]);
}

/** The slots in use once they reach 0, or after `withinMs`. */
async function slotsAfter(port: number, withinMs: number): Promise<number> {
	const deadline = performance.now() + withinMs;
	for (;;) {
		const inFlight = await slotsInUse(port);
		if (inFlight === 0 || performance.now() >= deadline) return inFlight;
		await sleep(10);
	}
}

/** A service that answers with `answer` instead of a decision. */
function answering(answer: (request: Request) => Promise<Response>): DecisionService {
	const inner = setup().service;
	return {
		decisionTelemetryMetrics: inner.decisionTelemetryMetrics,
		replaceRegistry: (registry) => inner.replaceRegistry(registry),
		fetch: answer,
		close: () => inner.close(),
	};
}

const FAST = "Bearer fast";
const SLOW = "Bearer slow";
/** Answers `FAST` requests after 20 ms and every other one after 250 ms. */
const timedService = () =>
	answering(async (request) => {
		await sleep(request.headers.get("authorization") === FAST ? 20 : 250);
		return new Response("ok");
	});

/** Connects, writes `payload` in `writes` pieces and never reads a byte of the answers. */
async function neverReads(port: number, payload: string, writes = 1): Promise<RawClient> {
	const client = await RawClient.connect(port);
	client.socket.pause();
	for (let index = 0; index < writes; index++) client.write(payload);
	return client;
}

/** One connection pipelines thousands of requests without credentials and reads nothing. */
async function pipelinedFlood() {
	const { service } = setup();
	const server = createDecisionServer({ service, metrics: { prometheus: true } });
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	const attacker = await neverReads(port, check("Bearer nobody").repeat(100), 40);
	await sleep(500);
	const inFlight = await slotsInUse(port);
	const other = (await exchange(port, check(ALICE_TOKEN))).status;
	attacker.destroy();
	await server.close();
	return { inFlight, other };
}

/** Enough connections to hold every slot, each with answers too large for the socket buffers. */
async function unreadAnswers() {
	const large = new Uint8Array(16 * 1024 * 1024);
	const service = answering(
		async (request) =>
			new Response(request.headers.get("authorization") === ALICE_TOKEN ? "ok" : large),
	);
	const requestDeadlineMs = 1000;
	const server = createDecisionServer({
		service,
		maxInFlight: 4,
		requestDeadlineMs,
		metrics: { prometheus: true },
	});
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	const attackers = [];
	for (let index = 0; index < 4; index++)
		attackers.push(await neverReads(port, check("Bearer nobody")));
	await sleep(requestDeadlineMs / 4);
	const during = { inFlight: await slotsInUse(port), other: 0 };
	during.other = (await exchange(port, check(ALICE_TOKEN))).status;
	await sleep(requestDeadlineMs * 1.5);
	const after = { inFlight: await slotsInUse(port), other: 0 };
	after.other = (await exchange(port, check(ALICE_TOKEN))).status;
	for (const attacker of attackers) attacker.destroy();
	await server.close();
	return { during, after };
}

/** A client that pipelines requests and disconnects before any of them is answered. */
async function pipelinedDisconnect() {
	const server = createDecisionServer({ service: timedService(), metrics: { prometheus: true } });
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	const client = await RawClient.connect(port);
	client.write(check(SLOW).repeat(8));
	await sleep(50);
	const during = await slotsInUse(port);
	client.destroy();
	const after = await slotsAfter(port, 500);
	await server.close();
	return { during, after };
}

/** One more request behind the 503 that closes a connection past its pipelining limit. */
async function requestAfterRefusal() {
	const server = createDecisionServer({ service: timedService(), metrics: { prometheus: true } });
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	const client = await RawClient.connect(port);
	client.write(check(FAST).repeat(2) + check(SLOW).repeat(7));
	await sleep(130);
	client.write(check(SLOW));
	const statuses: number[] = [];
	for (let index = 0; index < 9; index++) statuses.push((await client.next()).status);
	await client.closed;
	const inFlight = await slotsAfter(port, 500);
	const started = performance.now();
	await server.close();
	return { statuses, inFlight, closedPromptly: performance.now() - started < 1000 };
}

/**
 * Two pipelined answers too large for the socket buffers. The second is written at once and the
 * first after 1000 ms. The client starts reading at 2000 ms, past the 1500 ms the second answer has
 * been waiting but within the first one's own deadline, then stops before the second.
 */
async function queuedAnswers() {
	const size = 16 * 1024 * 1024;
	const requestDeadlineMs = 1500;
	const service = answering(async (request) => {
		if (request.headers.get("authorization") === SLOW) await sleep(1000);
		return new Response(new Uint8Array(size));
	});
	const server = createDecisionServer({
		service,
		requestDeadlineMs,
		metrics: { prometheus: true },
	});
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	// Not a `RawClient`, which keeps and recopies everything it has received.
	const socket = connect(port, "127.0.0.1");
	socket.on("error", () => undefined);
	socket.pause();
	socket.write(check(SLOW) + check(FAST));
	await sleep(2000);
	let received = 0;
	const first = new Promise<boolean>((resolve) => {
		socket.on("data", (chunk: Buffer) => {
			received += chunk.length;
			if (received <= size + 1024) return;
			socket.pause();
			resolve(true);
		});
		socket.once("close", () => resolve(false));
	});
	socket.resume();
	const firstDelivered = await first;
	await sleep(requestDeadlineMs / 2);
	const secondWaiting = await slotsInUse(port);
	await sleep(requestDeadlineMs);
	const secondExpired = await slotsInUse(port);
	socket.destroy();
	await server.close();
	return { firstDelivered, secondWaiting, secondExpired };
}

/** Keep the first response blocked until Node has parsed the rest of the cancelled request. */
async function cancelledBody() {
	const inner = setup().service;
	const cancelled = deferred<undefined>();
	const release = deferred<undefined>();
	const service = answering(async (request) => {
		const token = request.headers.get("authorization");
		if (token === SLOW) await release.promise;
		else if (token === FAST) {
			await request.text();
			release.resolve(undefined);
		} else {
			const response = await inner.fetch(request);
			cancelled.resolve(undefined);
			return response;
		}
		return new Response("ok");
	});
	const server = createDecisionServer({ service, requestDeadlineMs: 100 });
	const { port } = await server.listen({ port: 0 });
	const client = await RawClient.connect(port);
	const second = check(ALICE_TOKEN);
	client.write(check(SLOW) + second.slice(0, -1));
	await cancelled.promise;
	client.write(second.slice(-1) + check(FAST));
	const statuses = [];
	for (let i = 0; i < 3; i++) statuses.push((await client.next()).status);
	client.destroy();
	await server.close();
	await inner.close();
	return statuses;
}

/** A client that reads its answers keeps its connection past the delivery deadline. */
async function keepAlive() {
	const { service } = setup();
	const server = createDecisionServer({ service, requestDeadlineMs: 100 });
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	const client = await RawClient.connect(port);
	const statuses: number[] = [];
	for (const request of [http1("GET", "/healthz", [["Host", "a"]]), check(ALICE_TOKEN)]) {
		client.write(request);
		statuses.push((await client.next()).status);
		await sleep(300);
	}
	client.write(http1("GET", "/healthz", [["Host", "a"]]).repeat(4));
	for (let index = 0; index < 4; index++) statuses.push((await client.next()).status);
	client.destroy();
	await server.close();
	return { statuses };
}

/** TLS key and certificate files from the environment over a module that requires certificates. */
async function environmentTls() {
	const clock = new FakeClock();
	const running = await runDecisionServer({
		env: {
			ROLEBOOK_DECISION_SERVICE_CONFIG: "unused.mjs",
			ROLEBOOK_TLS_KEY_FILE: tlsFile("server.key"),
			ROLEBOOK_TLS_CERT_FILE: tlsFile("server.pem"),
			PORT: "0",
			HOST: "127.0.0.1",
		},
		importConfig: async () => ({
			default: {
				service: {
					clock,
					randomBytes: (length: number) => new Uint8Array(randomBytes(length)),
					credentialVerifier: fakeVerifier(),
					initialRegistry: {
						grants: [
							{
								credentialId: "cred-alice",
								actorId: "svc-alice",
								scopeId: "acme",
								operations: ["check"],
								subjectSelector: { kind: "any_in_scope" },
							},
						],
						scopes: [
							{
								scopeId: "acme",
								generation: "acme-gen-1",
								modelId: "model-main",
								policyGeneration: "policy-1",
								policyP1: POLICY_BYTES,
								authorityProfileId: PROFILE,
								provider: {
									load: async (input: never) => ({
										kind: "complete",
										bytes: p1(documentObject(input, {}, clock)),
									}),
								},
								maxFactAgeMs: 5000,
							},
						],
					},
				},
				server: {
					tls: { key: "unused", cert: "unused", ca: pem("ca.pem"), requestCert: true },
				},
			},
		}),
		log: () => undefined,
	});
	const { port } = running.address;
	const status = (client: object) =>
		exchange(port, check(ALICE_TOKEN), { ca: pem("ca.pem"), ...client }).then(
			(response) => response.status,
			() => "refused",
		);
	const without = await status({});
	const withCertificate = await status({ key: pem("client.key"), cert: pem("client.pem") });
	await running.stop();
	return { without, withCertificate };
}

/** Repeated header fields whose names every JavaScript object inherits. */
async function inheritedNames() {
	const { service } = setup();
	const server = createDecisionServer({ service });
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	const answers: Record<string, unknown> = {};
	for (const name of ["constructor", "__proto__", "toString", "x-other"]) {
		const repeat = [name, "a"] as const;
		const response = await exchange(port, check(ALICE_TOKEN, [repeat, repeat]));
		answers[`two ${name}`] = [
			response.status,
			(JSON.parse(response.body) as Record<string, unknown>)["kind"],
		];
	}
	await server.close();
	return answers;
}

/** A key server slower than the service's 500 ms authentication deadline, called in sequence. */
async function slowKeyServer() {
	const encode = (value: object | Uint8Array) =>
		Buffer.from(value instanceof Uint8Array ? value : JSON.stringify(value)).toString("base64url");
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const { kty, crv, x } = await crypto.subtle.exportKey("jwk", pair.publicKey);
	let requests = 0;
	const answer: RequestListener = (_request, response) => {
		requests++;
		setTimeout(() => {
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ keys: [{ kty, crv, x, kid: "k1" }] }));
		}, 800);
	};
	const keyServer = createServer(answer);
	await new Promise<void>((resolve) => keyServer.listen(0, "127.0.0.1", resolve));
	const verifier = createJwksCredentialVerifier({
		issuer: "https://issuer.example.test/",
		audience: "rolebook-decisions",
		jwksUri: `http://127.0.0.1:${(keyServer.address() as AddressInfo).port}/jwks`,
	});
	const claims = {
		iss: "https://issuer.example.test/",
		aud: "rolebook-decisions",
		sub: "svc-alice",
		azp: "cred-alice",
		exp: Math.floor(Date.now() / 1000) + 600,
	};
	const signed = `${encode({ alg: "EdDSA", kid: "k1" })}.${encode(claims)}`;
	const signature = await crypto.subtle.sign(
		{ name: "Ed25519" },
		pair.privateKey,
		new TextEncoder().encode(signed),
	);
	const token = `Bearer ${signed}.${encode(new Uint8Array(signature))}`;
	const outcomes: string[] = [];
	for (let index = 0; index < 5; index++) {
		const signal = AbortSignal.timeout(500);
		const input = { authorization: token, signal, deadlineMonotonicMs: 0 };
		outcomes.push(
			await verifier.verify(input).then(
				(identity) => identity?.actorId ?? "null",
				() => "no keys yet",
			),
		);
	}
	keyServer.closeAllConnections();
	keyServer.close();
	return { requests, first: outcomes[0], last: outcomes.at(-1) };
}

const scenarios: Readonly<Record<string, () => Promise<unknown>>> = {
	pipelinedFlood,
	unreadAnswers,
	pipelinedDisconnect,
	requestAfterRefusal,
	queuedAnswers,
	cancelledBody,
	keepAlive,
	environmentTls,
	inheritedNames,
	slowKeyServer,
};
const result = await (scenarios[process.argv[2] as string] as () => Promise<unknown>)();
console.log(JSON.stringify({ node: process.versions.node, result }));
process.exit(0);
