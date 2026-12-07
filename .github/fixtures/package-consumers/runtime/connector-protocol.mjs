import assert from "node:assert/strict";
import {
	canonicalJson,
	Command,
	generateSigningKeyPair,
	parseFrame,
	PROTOCOL_VERSION,
	reconnectDelay,
	RECONNECT_MAX_MS,
	signEnvelope,
	verifyEnvelope,
} from "@rolebook/connector-protocol";

// The packed wire protocol on Node: canonical JSON, frame parsing, and Ed25519 signing through
// Web Crypto. `./testing` (the conformance suite and fakes) needs `bun:test` and `Bun.serve`, so
// it runs only on Bun and is not loaded here.
assert.equal(PROTOCOL_VERSION, 1);
assert.equal(canonicalJson({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
assert.deepEqual(parseFrame(JSON.stringify({ type: "ping", v: 1, nonce: "n-1" })), {
	type: "ping",
	v: 1,
	nonce: "n-1",
});
assert.throws(() => parseFrame(JSON.stringify({ type: "ping", v: 2, nonce: "n-1" })));
assert.throws(() => parseFrame({ type: "ping", v: 1, nonce: "n-1" }), /Invalid text frame/);
for (let attempt = 0; attempt < 12; attempt += 1) {
	const delay = reconnectDelay(attempt);
	assert.ok(delay >= 0 && delay <= RECONNECT_MAX_MS, `attempt ${attempt}: ${delay}`);
}

const key = await generateSigningKeyPair();
const now = new Date("2026-01-01T00:00:00.000Z");
const signed = await signEnvelope(
	{
		type: "command",
		v: 1,
		id: "envelope-1",
		commandId: null,
		environmentId: "env-runtime",
		seq: 0,
		issuedAt: now.toISOString(),
		expiresAt: new Date(now.getTime() + 15_000).toISOString(),
		kid: key.kid,
		name: "directory.listCustomers",
		params: { limit: 10 },
	},
	key.privateKey,
);
assert.equal(Command.safeParse(signed).success, true);
const keys = [{ kid: key.kid, publicKey: key.publicKey }];
assert.deepEqual(await verifyEnvelope(signed, keys, { environmentId: "env-runtime", now }), {
	ok: true,
});
const tampered = { ...signed, params: { limit: 11 } };
assert.equal(
	(await verifyEnvelope(tampered, keys, { environmentId: "env-runtime", now })).code,
	"BAD_SIGNATURE",
);
assert.equal(
	(await verifyEnvelope(signed, keys, { environmentId: "env-other", now })).code,
	"WRONG_ENVIRONMENT",
);
assert.equal(
	(await verifyEnvelope(signed, [], { environmentId: "env-runtime", now })).code,
	"UNKNOWN_KEY",
);
console.log(
	JSON.stringify({ connectorProtocol: import.meta.resolve("@rolebook/connector-protocol") }),
);
