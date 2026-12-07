import { afterEach, describe, expect, test } from "bun:test";
import type {
	CredentialVerifier,
	CredentialVerifierInput,
	TransportContext,
	VerifiedPeerCertificate,
} from "../src/index.js";
import { readPeerCertificate, readTransport } from "../src/transport.js";
import {
	ALICE_TOKEN,
	checkPath,
	cleanup,
	envelope,
	IDENTITIES,
	json,
	MEDIA,
	post,
	setup,
} from "./helpers.js";

afterEach(cleanup);

export const CERTIFICATE: VerifiedPeerCertificate = Object.freeze({
	fingerprint256: "ab".repeat(32),
	subject: "CN=billing,O=Example",
	issuer: "CN=Example Internal CA",
	subjectAltNames: Object.freeze(["URI:spiffe://example.test/billing"]),
	serialNumber: "0A1B",
	validFromMs: 1_700_000_000_000,
	validToMs: 1_900_000_000_000,
});

/** Accepts the table's Bearer tokens, and the certificate above when no header was sent. */
function transportVerifier(): CredentialVerifier & { calls: CredentialVerifierInput[] } {
	const calls: CredentialVerifierInput[] = [];
	return {
		calls,
		verify: async (input) => {
			calls.push(input);
			if (input.authorization !== undefined) {
				const identity = IDENTITIES[input.authorization];
				return identity === undefined ? null : { ...identity };
			}
			return input.transport?.peerCertificate?.fingerprint256 === CERTIFICATE.fingerprint256
				? { credentialId: "cred-alice", actorId: "svc-alice" }
				: null;
		},
	};
}

function harness(transportAuth?: string) {
	const verifier = transportVerifier();
	const built = setup({
		verifier: verifier as never,
		...(transportAuth === undefined ? {} : { extraConfig: { transportAuth } }),
	});
	return { ...built, verifier };
}

async function call(
	built: ReturnType<typeof harness>,
	options: { token?: string | null; headers?: Record<string, string> },
	transport?: unknown,
) {
	const response = await built.service.fetch(
		post(checkPath(), envelope(), options),
		transport as TransportContext,
	);
	return { status: response.status, body: await json(response) };
}

const SPOOFED = {
	"x-forwarded-client-cert": `Hash=${"ab".repeat(32)};Subject="CN=billing"`,
	"x-client-cert": "-----BEGIN CERTIFICATE-----MIIB-----END CERTIFICATE-----",
	"ssl-client-cert": "spoofed",
	"x-ssl-client-verify": "SUCCESS",
};

describe("S13 transport identity seam", () => {
	test("the default is bearer: a certificate without a header is 401 and never verified", async () => {
		const built = harness();
		const result = await call(built, { token: null }, { peerCertificate: CERTIFICATE });
		expect(result.status).toBe(401);
		expect(result.body["error"]).toBe("unauthenticated");
		expect(built.verifier.calls).toHaveLength(0);
	});

	test("explicit bearer behaves like the default and a Bearer call still succeeds", async () => {
		const built = harness("bearer");
		expect((await call(built, { token: null }, { peerCertificate: CERTIFICATE })).status).toBe(401);
		const ok = await call(built, {});
		expect(ok.status).toBe(200);
		expect(Object.keys(built.verifier.calls[0] as object).sort()).toEqual([
			"authorization",
			"deadlineMonotonicMs",
			"signal",
		]);
	});

	test("under bearer a supplied transport reaches the verifier beside the header", async () => {
		const built = harness();
		const ok = await call(built, {}, { peerCertificate: CERTIFICATE });
		expect(ok.status).toBe(200);
		const input = built.verifier.calls[0] as CredentialVerifierInput;
		expect(input.authorization).toBe(ALICE_TOKEN);
		expect(input.transport?.peerCertificate).toEqual(CERTIFICATE);
		expect(Object.isFrozen(input.transport)).toBe(true);
		expect(input.transport?.peerCertificate).not.toBe(CERTIFICATE);
	});

	test("cert-only mTLS succeeds under mtls", async () => {
		const built = harness("mtls");
		const result = await call(built, { token: null }, { peerCertificate: CERTIFICATE });
		expect(result.status).toBe(200);
		expect(result.body["kind"]).toBe("decision");
		const input = built.verifier.calls[0] as CredentialVerifierInput;
		expect(input.authorization).toBeUndefined();
		expect(input.transport?.peerCertificate?.fingerprint256).toBe(CERTIFICATE.fingerprint256);
	});

	test("under mtls a Bearer header alone is 401 and never verified", async () => {
		const built = harness("mtls");
		const result = await call(built, {});
		expect(result.status).toBe(401);
		expect(built.verifier.calls).toHaveLength(0);
	});

	test("under mtls a valid Bearer header never reaches the verifier beside a certificate", async () => {
		const built = harness("mtls");
		const registered = await call(built, {}, { peerCertificate: CERTIFICATE });
		expect(registered.status).toBe(200);
		const input = built.verifier.calls[0] as CredentialVerifierInput;
		expect(input.authorization).toBeUndefined();
		expect(input.transport?.peerCertificate?.fingerprint256).toBe(CERTIFICATE.fingerprint256);
		// A valid Bearer token cannot vouch for a certificate no identity is registered for.
		const unregistered = await call(
			built,
			{},
			{ peerCertificate: { ...CERTIFICATE, fingerprint256: "cd".repeat(32) } },
		);
		expect(unregistered.status).toBe(401);
		expect(unregistered.body["error"]).toBe("unauthenticated");
		expect((built.verifier.calls[1] as CredentialVerifierInput).authorization).toBeUndefined();
	});

	test("bearer_or_mtls keeps the header beside the certificate for bearer-first dispatch", async () => {
		const built = harness("bearer_or_mtls");
		const unregistered = { ...CERTIFICATE, fingerprint256: "cd".repeat(32) };
		const result = await call(built, {}, { peerCertificate: unregistered });
		expect(result.status).toBe(200);
		expect((built.verifier.calls[0] as CredentialVerifierInput).authorization).toBe(ALICE_TOKEN);
	});

	test("spoofed proxy certificate headers never supply a peer certificate", async () => {
		for (const mode of ["mtls", "bearer_or_mtls"]) {
			const built = harness(mode);
			const result = await call(built, { token: null, headers: SPOOFED });
			expect(result.status).toBe(401);
			expect(built.verifier.calls).toHaveLength(0);
			const empty = await call(built, { token: null, headers: SPOOFED }, {});
			expect(empty.status).toBe(401);
			const absent = await call(
				built,
				{ token: null, headers: SPOOFED },
				{ peerCertificate: undefined },
			);
			expect(absent.status).toBe(401);
			expect(built.verifier.calls).toHaveLength(0);
		}
	});

	test("bearer_or_mtls accepts either credential; missing both is 401", async () => {
		const built = harness("bearer_or_mtls");
		expect((await call(built, {})).status).toBe(200);
		expect((await call(built, { token: null }, { peerCertificate: CERTIFICATE })).status).toBe(200);
		expect((await call(built, { token: null })).status).toBe(401);
		expect(built.verifier.calls).toHaveLength(2);
	});

	test("a malformed Authorization header never falls back to the certificate", async () => {
		for (const mode of ["mtls", "bearer_or_mtls"]) {
			const built = harness(mode);
			const result = await call(
				built,
				{ token: "Basic dXNlcjpwYXNz" },
				{ peerCertificate: CERTIFICATE },
			);
			expect(result.status).toBe(401);
			expect(built.verifier.calls).toHaveLength(0);
		}
	});

	test("an unrecognized certificate is the verifier's null: 401", async () => {
		const built = harness("mtls");
		const result = await call(
			built,
			{ token: null },
			{ peerCertificate: { ...CERTIFICATE, fingerprint256: "cd".repeat(32) } },
		);
		expect(result.status).toBe(401);
		expect(built.verifier.calls).toHaveLength(1);
	});

	test("a verifier throw under mtls is 503 authentication_unavailable", async () => {
		const built = setup({
			verifier: {
				calls: [],
				verify: async () => {
					throw new Error("trust store offline");
				},
			} as never,
			extraConfig: { transportAuth: "mtls" },
		});
		const response = await built.service.fetch(post(checkPath(), envelope(), { token: null }), {
			peerCertificate: CERTIFICATE,
		});
		expect(response.status).toBe(503);
		expect((await json(response))["error"]).toBe("authentication_unavailable");
	});

	test("a malformed transport argument is a host fault, refused before the verifier", async () => {
		const built = harness("bearer_or_mtls");
		const faults: unknown[] = [
			null,
			"cert",
			[],
			{ peerCertificate: CERTIFICATE, extra: true },
			{ other: 1 },
			{ peerCertificate: { ...CERTIFICATE, fingerprint256: "AB".repeat(32) } },
			Object.defineProperty({}, "peerCertificate", { get: () => CERTIFICATE, enumerable: true }),
		];
		for (const transport of faults) {
			const result = await call(built, {}, transport);
			expect(result.status).toBe(500);
			expect(result.body["error"]).toBe("internal_fault");
		}
		expect(built.verifier.calls).toHaveLength(0);
	});

	test("a host runtime's callback context is ignored, never identity evidence", async () => {
		class HostServer {
			readonly peerCertificate = CERTIFICATE;
		}
		const contexts: unknown[] = [
			new HostServer(),
			new Map(),
			Object.create({ peerCertificate: 1 }),
		];
		for (const context of contexts) {
			const bearer = harness();
			expect((await call(bearer, {}, context)).status).toBe(200);
			expect(bearer.verifier.calls[0]?.transport).toBeUndefined();
			const mtls = harness("mtls");
			const refused = await call(mtls, { token: null }, context);
			expect(refused.status).toBe(401);
			expect(refused.body["error"]).toBe("unauthenticated");
			expect(mtls.verifier.calls).toHaveLength(0);
		}
	});

	test("transportAuth is validated at construction", () => {
		for (const transportAuth of ["MTLS", "none", 1, null])
			expect(() => setup({ extraConfig: { transportAuth } })).toThrow(TypeError);
	});
});

describe("S13 peer certificate grammar", () => {
	test("a valid certificate is copied and frozen", () => {
		const names = ["URI:spiffe://example.test/a", "DNS:a.example.test"];
		const copy = readPeerCertificate({ ...CERTIFICATE, subjectAltNames: names });
		expect(copy?.subjectAltNames).toEqual(names);
		expect(Object.isFrozen(copy)).toBe(true);
		expect(Object.isFrozen(copy?.subjectAltNames)).toBe(true);
		expect(readPeerCertificate({ ...CERTIFICATE, subjectAltNames: [] })).toBeDefined();
	});

	test("every field is closed and checked", () => {
		const bad: unknown[] = [
			undefined,
			{ ...CERTIFICATE, extra: 1 },
			{ ...CERTIFICATE, fingerprint256: "ab" },
			{ ...CERTIFICATE, subject: "" },
			{ ...CERTIFICATE, subject: "CN=é" },
			{ ...CERTIFICATE, issuer: 1 },
			{ ...CERTIFICATE, serialNumber: "0a1b" },
			{ ...CERTIFICATE, serialNumber: 5 },
			{ ...CERTIFICATE, validFromMs: -1 },
			{ ...CERTIFICATE, validToMs: 1.5 },
			{ ...CERTIFICATE, validFromMs: 2, validToMs: 1 },
			{ ...CERTIFICATE, subjectAltNames: "URI:x" },
			{ ...CERTIFICATE, subjectAltNames: [1] },
			{ ...CERTIFICATE, subjectAltNames: ["nocolon"] },
			{ ...CERTIFICATE, subjectAltNames: Array.from({ length: 65 }, () => "DNS:a") },
		];
		for (const value of bad) expect(readPeerCertificate(value)).toBeUndefined();
		const { serialNumber: _omitted, ...missing } = CERTIFICATE;
		expect(readPeerCertificate({ ...missing, other: "x" })).toBeUndefined();
	});

	test("readTransport distinguishes absence, empty and invalid", () => {
		expect(readTransport(undefined)).toBeUndefined();
		expect(readTransport({})).toEqual({});
		expect(readTransport({ peerCertificate: undefined })).toEqual({});
		expect(readTransport({ peerCertificate: CERTIFICATE })).toEqual({
			peerCertificate: CERTIFICATE,
		});
		expect(readTransport(5)).toBe("invalid");
		expect(readTransport([])).toBe("invalid");
		expect(
			readTransport(Object.assign(Object.create(null), { peerCertificate: CERTIFICATE })),
		).toEqual({
			peerCertificate: CERTIFICATE,
		});
		expect(
			readTransport(
				new (class Server {
					readonly port = 0;
				})(),
			),
		).toBeUndefined();
		const throwing = new Proxy(
			{},
			{
				getPrototypeOf() {
					throw new Error("trap");
				},
			},
		);
		expect(readTransport(throwing)).toBe("invalid");
	});
});

describe("S13 direct Bun.serve mounting", () => {
	async function request(server: Bun.Server<undefined>) {
		try {
			const response = await fetch(new URL(checkPath(), server.url), {
				method: "POST",
				headers: { "content-type": MEDIA, authorization: ALICE_TOKEN },
				body: JSON.stringify(envelope()),
			});
			return { status: response.status, body: await json(response) };
		} finally {
			await server.stop(true);
		}
	}

	test("fetch: service.fetch treats Bun's Server argument as no transport", async () => {
		const built = harness();
		const service = built.service;
		const result = await request(
			Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: service.fetch }),
		);
		expect(result.status).toBe(200);
		expect(result.body["kind"]).toBe("decision");
		expect(built.verifier.calls[0]?.transport).toBeUndefined();
	});

	test("the explicit one-argument wrapper behaves the same", async () => {
		const built = harness();
		const service = built.service;
		const result = await request(
			Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => service.fetch(req) }),
		);
		expect(result.status).toBe(200);
		expect(built.verifier.calls[0]?.transport).toBeUndefined();
	});

	test("under mtls a direct mount without a certificate is 401, not a host fault", async () => {
		const built = harness("mtls");
		const result = await request(
			Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: built.service.fetch }),
		);
		expect(result.status).toBe(401);
		expect(result.body["error"]).toBe("unauthenticated");
		expect(built.verifier.calls).toHaveLength(0);
	});
});
