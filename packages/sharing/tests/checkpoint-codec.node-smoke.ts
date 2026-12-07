import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createCheckpointCodec } from "../dist/checkpoint-codec.js";
import {
	captureCheckpointPayload,
	createCheckpointObservationRegistry,
	type CheckpointProducerRegistration,
} from "../dist/checkpoint-contract.js";

const fixture = JSON.parse(
	readFileSync(new URL("./fixtures/checkpoints/python-hs256.json", import.meta.url), "utf8"),
) as { token: string; secretHex: string; payloadJson: string };
const payload = captureCheckpointPayload(JSON.parse(fixture.payloadJson));
const { issuer, audience, authority, principal, operationScope, profile } = payload;
const context = { issuer, audience, authority, principal, operationScope, profile };
const { restoreEpoch, ...boundAuthority } = authority;
const now = payload.issuedAtMs;
const key = new Uint8Array(Buffer.from(fixture.secretHex, "hex"));
const codec = createCheckpointCodec({
	issuer,
	audience,
	authority: boundAuthority,
	now: () => now,
	trustedState: {
		keyring: {
			generation: "1",
			observedAtMs: now - 1,
			expiresAtMs: now + 200000,
			signingKeyId: "key1",
			keys: [
				{
					issuer,
					keyId: "key1",
					algorithm: "HS256",
					state: "signing",
					notBeforeMs: now - 1,
					signUntilMs: now + 100000,
					verifyUntilMs: now + 200000,
					secret: key,
				},
			],
		},
		epochLease: {
			authority: boundAuthority,
			restoreEpoch,
			generation: "1",
			observedAtMs: now - 1,
			expiresAtMs: now + 200000,
		},
	},
});
const verified = await codec.verify({ token: fixture.token, expected: context });
assert.equal(verified.status, "ok");
if (verified.status === "ok") assert.deepEqual(verified.value, payload);
const registry = createCheckpointObservationRegistry(
	context,
	payload.floors.map(({ domain, scope }, i) => ({
		domain,
		scope,
		producerId: `producer${i}`,
	})) as CheckpointProducerRegistration[],
);
const issued = await codec.issue({
	context,
	registry,
	ttlMs: 60000,
	snapshot: {
		context,
		mode: "consistentLocalSnapshot",
		snapshotId: "snapshot1",
		observedAtMs: now,
		validUntilMs: now + 60000,
		observations: payload.floors.map((floor, i) => ({ floor, producerId: `producer${i}` })),
	},
});
assert.equal(issued.status, "ok");
if (issued.status === "ok") {
	const parts = issued.value.token.split(".");
	assert.equal(
		parts[2],
		createHmac("sha256", key).update(`${parts[0]}.${parts[1]}`).digest("base64url"),
	);
	assert.equal((await codec.verify({ token: issued.value.token, expected: context })).status, "ok");
}
console.log(
	JSON.stringify({
		runtime: process.version,
		pythonVector: true,
		issuance: true,
		independentNodeHmac: true,
		roundTrip: true,
	}),
);
