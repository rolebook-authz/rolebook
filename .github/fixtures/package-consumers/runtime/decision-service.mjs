import assert from "node:assert/strict";
import { createDecisionService } from "@rolebook/decision-service";
import { createJwksCredentialVerifier } from "@rolebook/decision-service/jwks";
import {
	createCompositeCredentialVerifier,
	createMtlsCredentialVerifier,
} from "@rolebook/decision-service/mtls";
import { createDecisionServer } from "@rolebook/decision-service/server";
import { createPostgresSharingAuthorityProvider } from "@rolebook/decision-service/sharing-postgres";
import { createSqliteSharingAuthorityProvider } from "@rolebook/decision-service/sharing-sqlite";

// A transport smoke test, not a production credential-adapter qualification.
const service = createDecisionService({
	clock: {
		wallNowMs: () => Date.now(),
		monotonicNowMs: () => performance.now(),
	},
	randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
	credentialVerifier: { verify: async () => null },
	initialRegistry: { grants: [], scopes: [] },
});

try {
	const missing = await service.fetch(new Request("https://rolebook.invalid/missing"));
	assert.equal(missing.status, 404);
	assert.equal(missing.headers.get("Cache-Control"), "no-store");
	assert.equal((await missing.json()).error, "route_not_found");
	const unauthorized = await service.fetch(
		new Request("https://rolebook.invalid/v1/scopes/test/decisions:check", {
			method: "POST",
			headers: {
				"Content-Type": "application/vnd.rolebook.decision-service.v1+json",
				Authorization: "Bearer test-only-token",
			},
			body: "{}",
		}),
	);
	assert.equal(unauthorized.status, 401);
	const result = await unauthorized.json();
	assert.equal(result.kind, "no_decision");
	assert.equal(result.error, "unauthenticated");
	assert.equal(Object.hasOwn(result, "allowed"), false);
} finally {
	await service.close();
}

// The sidecar listener on this runtime: health, readiness and a decision route over a socket.
const hosted = createDecisionService({
	clock: { wallNowMs: () => Date.now(), monotonicNowMs: () => performance.now() },
	randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
	credentialVerifier: createCompositeCredentialVerifier({
		bearer: { verify: async () => null },
		mtls: createMtlsCredentialVerifier({
			identities: [{ fingerprint256: "ab".repeat(32), credentialId: "c", actorId: "a" }],
		}),
	}),
	transportAuth: "bearer_or_mtls",
	initialRegistry: { grants: [], scopes: [] },
});
const server = createDecisionServer({ service: hosted });
try {
	const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
	assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
	assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
	const denied = await fetch(`http://127.0.0.1:${port}/v1/scopes/test/decisions:check`, {
		method: "POST",
		headers: {
			"content-type": "application/vnd.rolebook.decision-service.v1+json",
			"x-forwarded-client-cert": `Hash=${"ab".repeat(32)}`,
		},
		body: "{}",
	});
	assert.equal(denied.status, 401);
	assert.equal((await denied.json()).error, "unauthenticated");
} finally {
	await server.close();
}

assert.throws(
	() => createJwksCredentialVerifier({ issuer: "", audience: "a", keys: { keys: [] } }),
	TypeError,
);
assert.equal(
	typeof createJwksCredentialVerifier({
		issuer: "https://issuer.example",
		audience: "decision-service",
		jwksUri: "https://issuer.example/.well-known/jwks.json",
	}).verify,
	"function",
);
assert.throws(() => createPostgresSharingAuthorityProvider({}), TypeError);
assert.throws(() => createSqliteSharingAuthorityProvider({}), TypeError);
