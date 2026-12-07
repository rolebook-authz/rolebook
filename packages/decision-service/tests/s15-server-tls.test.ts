import { afterEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import type {
	CredentialVerifier,
	CredentialVerifierInput,
	VerifiedPeerCertificate,
} from "../src/index.js";
import { createMtlsCredentialVerifier } from "../src/mtls.js";
import { createDecisionServer, type DecisionServer } from "../src/server/index.js";
import { certificateFromDer, peerCertificateFromSocket } from "../src/server/peer.js";
import { parseSingleResponse } from "./fixtures/sdk-response-parser.js";
import { ALICE_TOKEN, checkPath, cleanup, envelope, IDENTITIES, MEDIA, setup } from "./helpers.js";
import { asWire, exchange, http1, pem } from "./s15-server-wire.js";

const servers: DecisionServer[] = [];

afterEach(async () => {
	await Promise.all([...servers.splice(0).map((server) => server.close()), cleanup()]);
});

const BODY = JSON.stringify(envelope());
const CLIENT_SAN = "URI:spiffe://rolebook.test/billing";

function request(extra: readonly (readonly [string, string])[] = []): string {
	return http1(
		"POST",
		checkPath(),
		[
			["Host", "localhost"],
			["Content-Type", MEDIA],
			["Content-Length", String(Buffer.byteLength(BODY))],
			...extra,
		],
		BODY,
	);
}

/** Records what the service handed the verifier, then answers like the mTLS verifier would. */
function recording(inner: CredentialVerifier): CredentialVerifier & {
	inputs: CredentialVerifierInput[];
} {
	const inputs: CredentialVerifierInput[] = [];
	return {
		inputs,
		verify: async (input) => {
			inputs.push(input);
			return inner.verify(input);
		},
	};
}

function mtlsVerifier() {
	return recording(
		createMtlsCredentialVerifier({
			identities: [
				{ subjectAltName: CLIENT_SAN, credentialId: "cred-alice", actorId: "svc-alice" },
			],
		}),
	);
}

async function tlsServer(transportAuth: string, requestCert = true) {
	const verifier = mtlsVerifier();
	const built = setup({ verifier: verifier as never, extraConfig: { transportAuth } });
	const server = createDecisionServer({
		service: built.service,
		tls: {
			key: pem("server.key"),
			cert: pem("server.pem"),
			ca: pem("ca.pem"),
			requestCert,
			minVersion: "TLSv1.3",
		},
	});
	servers.push(server);
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	return { built, verifier, port };
}

const CLIENT = { ca: pem("ca.pem"), key: pem("client.key"), cert: pem("client.pem") };

describe("S15 server: TLS and client certificates", () => {
	test("cert-only mTLS succeeds under transportAuth mtls with the mapped certificate", async () => {
		const { verifier, port } = await tlsServer("mtls");
		const response = await exchange(port, request(), CLIENT);
		expect(response.status).toBe(200);
		expect(parseSingleResponse(asWire(response))).toMatchObject({ kind: "decision" });
		const certificate = verifier.inputs[0]?.transport?.peerCertificate as VerifiedPeerCertificate;
		const reference = new X509Certificate(pem("client.pem"));
		expect(certificate).toEqual({
			fingerprint256: reference.fingerprint256.replaceAll(":", "").toLowerCase(),
			subject: "CN=billing, O=Rolebook Tests",
			issuer: "CN=Rolebook Test-Only CA, O=Rolebook Tests",
			subjectAltNames: [CLIENT_SAN, "DNS:billing.rolebook.test"],
			serialNumber: reference.serialNumber.toUpperCase(),
			validFromMs: Date.parse(reference.validFrom),
			validToMs: Date.parse(reference.validTo),
		});
	});

	test("the same certificate without a Bearer header is 401 under transportAuth bearer", async () => {
		const { verifier, port } = await tlsServer("bearer");
		const response = await exchange(port, request(), CLIENT);
		expect(response.status).toBe(401);
		expect(parseSingleResponse(asWire(response))).toMatchObject({ error: "unauthenticated" });
		expect(verifier.inputs).toHaveLength(0);
	});

	test("a certificate from another CA, or none, never completes the handshake", async () => {
		const { verifier, port } = await tlsServer("mtls");
		const rogue = { ca: pem("ca.pem"), key: pem("rogue.key"), cert: pem("rogue.pem") };
		await expect(exchange(port, request(), rogue)).rejects.toThrow();
		await expect(exchange(port, request(), { ca: pem("ca.pem") })).rejects.toThrow();
		expect(verifier.inputs).toHaveLength(0);
	});

	test("TLS without client certificates serves Bearer callers and supplies no certificate", async () => {
		const bearer = recording({
			verify: async (input) => {
				const identity =
					input.authorization === undefined ? undefined : IDENTITIES[input.authorization];
				return identity === undefined ? null : { ...identity };
			},
		});
		const built = setup({ verifier: bearer as never });
		const server = createDecisionServer({
			service: built.service,
			tls: { key: pem("server.key"), cert: pem("server.pem") },
		});
		servers.push(server);
		const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
		const response = await exchange(port, request([["Authorization", ALICE_TOKEN]]), {
			ca: pem("ca.pem"),
		});
		expect(response.status).toBe(200);
		expect(bearer.inputs[0]?.transport).toBeUndefined();
	});
});

const PROXIED: VerifiedPeerCertificate = Object.freeze({
	fingerprint256: "cd".repeat(32),
	subject: "CN=billing",
	issuer: "CN=Proxy CA",
	subjectAltNames: Object.freeze([CLIENT_SAN]),
	serialNumber: "01",
	validFromMs: 0,
	validToMs: 4_000_000_000_000,
});

async function proxyServer(trustedProxyAddresses: string[]) {
	const verifier = mtlsVerifier();
	const built = setup({ verifier: verifier as never, extraConfig: { transportAuth: "mtls" } });
	const decoded: string[] = [];
	const server = createDecisionServer({
		service: built.service,
		proxyClientCertificate: {
			header: "x-forwarded-client-cert",
			trustedProxyAddresses,
			decode: (value) => {
				decoded.push(value);
				if (value === "throw") throw new Error("decoder bug");
				if (value === "garbage") return { nope: true } as never;
				return value === "good" ? PROXIED : undefined;
			},
		},
	});
	servers.push(server);
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	return { verifier, decoded, port };
}

describe("S15 server: proxy-supplied client certificates", () => {
	test("from a trusted proxy address the configured header supplies the certificate", async () => {
		const { verifier, port } = await proxyServer(["::ffff:127.0.0.1", "10.0.0.1"]);
		const ok = await exchange(port, request([["X-Forwarded-Client-Cert", "good"]]));
		expect(ok.status).toBe(200);
		expect(verifier.inputs[0]?.transport?.peerCertificate).toEqual(PROXIED);
		expect((await exchange(port, request([["X-Forwarded-Client-Cert", "unknown"]]))).status).toBe(
			401,
		);
		expect((await exchange(port, request([["X-Forwarded-Client-Cert", "garbage"]]))).status).toBe(
			401,
		);
		expect((await exchange(port, request())).status).toBe(401);
		const failed = await exchange(port, request([["X-Forwarded-Client-Cert", "throw"]]));
		expect(failed.status).toBe(503);
		expect(parseSingleResponse(asWire(failed))).toMatchObject({
			error: "authentication_unavailable",
		});
		const repeated = await exchange(
			port,
			request([
				["X-Forwarded-Client-Cert", "good"],
				["x-forwarded-client-cert", "good"],
			]),
		);
		expect(repeated.status).toBe(400);
	});

	test("from an untrusted address the header is stripped and never decoded", async () => {
		const { verifier, decoded, port } = await proxyServer(["10.0.0.1"]);
		const response = await exchange(
			port,
			request([
				["X-Forwarded-Client-Cert", "good"],
				["X-Client-Cert", "good"],
				["SSL-Client-Cert", "good"],
			]),
		);
		expect(response.status).toBe(401);
		expect(decoded).toHaveLength(0);
		expect(verifier.inputs).toHaveLength(0);
	});

	test("without proxy configuration a spoofed header is stripped under every mode", async () => {
		for (const transportAuth of ["mtls", "bearer_or_mtls"]) {
			const verifier = mtlsVerifier();
			const built = setup({ verifier: verifier as never, extraConfig: { transportAuth } });
			const server = createDecisionServer({ service: built.service });
			servers.push(server);
			const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
			const response = await exchange(
				port,
				request([["X-Forwarded-Client-Cert", `Hash=${"ab".repeat(32)};URI=${CLIENT_SAN}`]]),
			);
			expect(response.status).toBe(401);
			expect(verifier.inputs).toHaveLength(0);
		}
	});
});

describe("S15 peer certificate mapping", () => {
	test("non-TLS, unauthorized and certificate-less sockets supply nothing", () => {
		expect(peerCertificateFromSocket({})).toBeUndefined();
		expect(
			peerCertificateFromSocket({
				authorized: false,
				getPeerCertificate: () => ({ raw: new Uint8Array(1) }),
			}),
		).toBeUndefined();
		expect(
			peerCertificateFromSocket({ authorized: true, getPeerCertificate: () => ({}) }),
		).toBeUndefined();
		expect(
			peerCertificateFromSocket({ authorized: true, getPeerCertificate: () => null }),
		).toBeUndefined();
		expect(
			peerCertificateFromSocket({
				authorized: true,
				getPeerCertificate: () => ({ raw: new Uint8Array(0) }),
			}),
		).toBeUndefined();
	});

	test("DER that does not parse is no certificate", () => {
		expect(certificateFromDer(new Uint8Array([0x30, 0x03, 0x01, 0x01, 0xff]))).toBeUndefined();
	});

	test("non-ASCII names are escaped onto one printable line; no SAN is an empty list", () => {
		const der = new X509Certificate(pem("utf8-subject.pem")).raw;
		const certificate = certificateFromDer(new Uint8Array(der));
		expect(certificate?.subject).toBe("CN=b\\u00eflling, O=Rolebook Tests");
		expect(certificate?.subjectAltNames).toEqual([]);
	});
});
