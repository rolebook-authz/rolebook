// Runs the listener on Node.js, the container image's runtime, whose HTTP server treats pipelined
// requests and unread answers differently from Bun's. `s15-server-node.test.ts` bundles this file
// from source, runs `node <bundle> <scenario>` and asserts on the one JSON line it prints.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { DecisionService } from "../../../src/index.js";
import { createJwksCredentialVerifier } from "../../../src/jwks.js";
import { createDecisionServer, runDecisionServer } from "../../../src/server/index.js";
import {
	ALICE_TOKEN,
	checkPath,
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
	const inner = setup().service;
	const service: DecisionService = {
		decisionTelemetryMetrics: inner.decisionTelemetryMetrics,
		replaceRegistry: (registry) => inner.replaceRegistry(registry),
		fetch: async (request) =>
			new Response(request.headers.get("authorization") === ALICE_TOKEN ? "ok" : large),
		close: () => inner.close(),
	};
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
	keepAlive,
	environmentTls,
	inheritedNames,
	slowKeyServer,
};
const result = await (scenarios[process.argv[2] as string] as () => Promise<unknown>)();
console.log(JSON.stringify({ node: process.versions.node, result }));
process.exit(0);
