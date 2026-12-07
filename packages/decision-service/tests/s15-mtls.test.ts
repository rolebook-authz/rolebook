import { afterEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import type {
	CredentialVerifier,
	CredentialVerifierInput,
	VerifiedPeerCertificate,
} from "../src/index.js";
import { createCompositeCredentialVerifier, createMtlsCredentialVerifier } from "../src/mtls.js";
import { certificateFromDer } from "../src/server/peer.js";
import {
	ALICE_TOKEN,
	checkPath,
	cleanup,
	envelope,
	fakeVerifier,
	json,
	post,
	setup,
} from "./helpers.js";
import { pem } from "./s15-server-wire.js";

afterEach(cleanup);

const NOW = 1_800_000_000_000;
const SAN = "URI:spiffe://example.test/billing";

const CERTIFICATE: VerifiedPeerCertificate = Object.freeze({
	fingerprint256: "ab".repeat(32),
	subject: "CN=billing",
	issuer: "CN=Example Internal CA",
	subjectAltNames: Object.freeze([SAN, "DNS:billing.example.test"]),
	serialNumber: "0A1B",
	validFromMs: NOW - 1000,
	validToMs: NOW + 1000,
});

function input(
	peerCertificate?: VerifiedPeerCertificate,
	authorization?: string,
): CredentialVerifierInput {
	return {
		authorization,
		signal: new AbortController().signal,
		deadlineMonotonicMs: 0,
		...(peerCertificate === undefined ? {} : { transport: { peerCertificate } }),
	};
}

const clock = {
	now: NOW,
	wallNowMs(): number {
		return this.now;
	},
};

describe("S15 mTLS credential verifier", () => {
	test("matches by exact fingerprint or exact subject alternative name", async () => {
		const verifier = createMtlsCredentialVerifier({
			identities: [
				{ fingerprint256: "ab".repeat(32), credentialId: "cred-pinned", actorId: "svc-pinned" },
				{ subjectAltName: SAN, credentialId: "cred-billing", actorId: "svc-billing" },
			],
			clock,
		});
		expect(await verifier.verify(input(CERTIFICATE))).toEqual({
			credentialId: "cred-pinned",
			actorId: "svc-pinned",
		});
		const rotated = { ...CERTIFICATE, fingerprint256: "cd".repeat(32) };
		expect(await verifier.verify(input(rotated))).toEqual({
			credentialId: "cred-billing",
			actorId: "svc-billing",
		});
		const stranger = { ...rotated, subjectAltNames: ["URI:spiffe://example.test/billing/x"] };
		expect(await verifier.verify(input(stranger))).toBeNull();
	});

	test("no certificate is null and headers are never read", async () => {
		const verifier = createMtlsCredentialVerifier({
			identities: [{ subjectAltName: SAN, credentialId: "c", actorId: "a" }],
			clock,
		});
		expect(await verifier.verify(input(undefined, "Bearer anything"))).toBeNull();
		expect(await verifier.verify({ ...input(), transport: {} })).toBeNull();
	});

	test("a certificate outside its validity window is null", async () => {
		const verifier = createMtlsCredentialVerifier({
			identities: [{ subjectAltName: SAN, credentialId: "c", actorId: "a" }],
			clock,
		});
		clock.now = NOW + 1001;
		expect(await verifier.verify(input(CERTIFICATE))).toBeNull();
		clock.now = NOW - 1001;
		expect(await verifier.verify(input(CERTIFICATE))).toBeNull();
		clock.now = NOW;
		expect(await verifier.verify(input(CERTIFICATE))).not.toBeNull();
	});

	test("a certificate naming two different identities is ambiguous: null", async () => {
		const verifier = createMtlsCredentialVerifier({
			identities: [
				{ subjectAltName: SAN, credentialId: "c1", actorId: "a1" },
				{ subjectAltName: "DNS:billing.example.test", credentialId: "c2", actorId: "a2" },
			],
			clock,
		});
		expect(await verifier.verify(input(CERTIFICATE))).toBeNull();
	});

	test("the default clock is the system clock; a broken clock is unavailability", async () => {
		const verifier = createMtlsCredentialVerifier({
			identities: [{ subjectAltName: SAN, credentialId: "c", actorId: "a" }],
		});
		const current = { ...CERTIFICATE, validFromMs: 0, validToMs: Date.now() + 60_000 };
		expect(await verifier.verify(input(current))).toEqual({ credentialId: "c", actorId: "a" });
		const broken = createMtlsCredentialVerifier({
			identities: [{ subjectAltName: SAN, credentialId: "c", actorId: "a" }],
			clock: { wallNowMs: () => Number.NaN },
		});
		await expect(broken.verify(input(CERTIFICATE))).rejects.toThrow("clock");
	});

	test("identities are validated, closed and frozen at construction", async () => {
		const entry = { subjectAltName: SAN, credentialId: "c", actorId: "a" };
		const bad: unknown[] = [
			null,
			{ identities: [] },
			{ identities: "x" },
			{ identities: [entry], clock: { wallNowMs: 1 } },
			{ identities: [null] },
			{ identities: [{ ...entry, extra: 1 }] },
			{ identities: [{ ...entry, credentialId: "" }] },
			{ identities: [{ ...entry, actorId: 5 }] },
			{ identities: [{ credentialId: "c", actorId: "a" }] },
			{ identities: [{ ...entry, fingerprint256: "ab".repeat(32) }] },
			{ identities: [{ fingerprint256: "AB".repeat(32), credentialId: "c", actorId: "a" }] },
			{ identities: [{ fingerprint256: "ab:cd", credentialId: "c", actorId: "a" }] },
			{ identities: [{ ...entry, subjectAltName: "URI:" }] },
			{ identities: [{ ...entry, subjectAltName: 7 }] },
			{ identities: [entry, { ...entry, credentialId: "other" }] },
		];
		for (const options of bad)
			expect(() => createMtlsCredentialVerifier(options as never)).toThrow(TypeError);
		const mutable = { ...entry };
		const verifier = createMtlsCredentialVerifier({ identities: [mutable], clock });
		mutable.credentialId = "mutated";
		expect(await verifier.verify(input(CERTIFICATE))).toEqual({ credentialId: "c", actorId: "a" });
		expect(Object.isFrozen(verifier)).toBe(true);
	});
});

describe("S15 composite credential verifier", () => {
	const calls: string[] = [];
	const bearer: CredentialVerifier = {
		verify: async (value) => {
			calls.push("bearer");
			return value.authorization === "Bearer good" ? { credentialId: "b", actorId: "b" } : null;
		},
	};
	const mtls = createMtlsCredentialVerifier({
		identities: [{ subjectAltName: SAN, credentialId: "m", actorId: "m" }],
		clock,
	});

	test("routes by evidence: header to bearer, certificate alone to mtls, nothing to null", async () => {
		const composite = createCompositeCredentialVerifier({ bearer, mtls });
		expect(await composite.verify(input(CERTIFICATE, "Bearer good"))).toEqual({
			credentialId: "b",
			actorId: "b",
		});
		// A bad header never falls back to the certificate.
		expect(await composite.verify(input(CERTIFICATE, "Bearer bad"))).toBeNull();
		expect(await composite.verify(input(CERTIFICATE))).toEqual({ credentialId: "m", actorId: "m" });
		calls.length = 0;
		expect(await composite.verify(input())).toBeNull();
		expect(calls).toHaveLength(0);
	});

	test("verifier errors propagate; options are validated", async () => {
		const failing = createCompositeCredentialVerifier({
			bearer: {
				verify: () => {
					throw new Error("issuer offline");
				},
			},
			mtls: {
				verify: async () => {
					throw new Error("trust store offline");
				},
			},
		});
		await expect(failing.verify(input(undefined, "Bearer x"))).rejects.toThrow("issuer");
		await expect(failing.verify(input(CERTIFICATE))).rejects.toThrow("trust store");
		for (const options of [null, {}, { bearer, mtls: {} }, { bearer: null, mtls }])
			expect(() => createCompositeCredentialVerifier(options as never)).toThrow(TypeError);
	});
});

describe("S15 mTLS-only deployments bind identity to the certificate", () => {
	// `client.pem` is signed by the trusted test CA: the TLS stack would accept it.
	const caValid = certificateFromDer(new X509Certificate(pem("client.pem")).raw);
	if (caValid === undefined) throw new Error("client.pem fixture did not map");

	function service(transportAuth: "mtls" | "bearer_or_mtls", subjectAltName: string) {
		const bearer = fakeVerifier();
		const verifier = createCompositeCredentialVerifier({
			bearer,
			mtls: createMtlsCredentialVerifier({
				identities: [{ subjectAltName, credentialId: "cred-alice", actorId: "svc-alice" }],
			}),
		});
		const built = setup({
			verifier: { calls: [], verify: (input: CredentialVerifierInput) => verifier.verify(input) },
			extraConfig: { transportAuth },
		});
		return { built, bearer };
	}

	async function call(built: ReturnType<typeof setup>, token: string | null) {
		const response = await built.service.fetch(post(checkPath(), envelope(), { token }), {
			peerCertificate: caValid,
		});
		return { status: response.status, body: await json(response) };
	}

	test("a valid Bearer token beside an unregistered CA-valid certificate is 401", async () => {
		const { built, bearer } = service("mtls", "URI:spiffe://rolebook.test/someone-else");
		const result = await call(built, ALICE_TOKEN);
		expect(result.status).toBe(401);
		expect(result.body["error"]).toBe("unauthenticated");
		expect(bearer.calls).toHaveLength(0);
	});

	test("a registered certificate authenticates whether or not a header is sent", async () => {
		const { built, bearer } = service("mtls", "URI:spiffe://rolebook.test/billing");
		expect((await call(built, ALICE_TOKEN)).status).toBe(200);
		expect((await call(built, null)).status).toBe(200);
		expect(bearer.calls).toHaveLength(0);
	});

	test("a malformed header beside a registered certificate is still 401 under mtls", async () => {
		const { built } = service("mtls", "URI:spiffe://rolebook.test/billing");
		expect((await call(built, "Basic dXNlcjpwYXNz")).status).toBe(401);
	});

	test("bearer-first dispatch is reserved for bearer_or_mtls", async () => {
		const { built, bearer } = service("bearer_or_mtls", "URI:spiffe://rolebook.test/someone-else");
		expect((await call(built, ALICE_TOKEN)).status).toBe(200);
		expect(bearer.calls).toHaveLength(1);
	});
});
