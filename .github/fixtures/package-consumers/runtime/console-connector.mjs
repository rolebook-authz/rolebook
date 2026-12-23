import assert from "node:assert/strict";
import {
	CONNECTOR_ENVIRONMENT_VARIABLES,
	createMemoryConnectorStateStore,
	parseConnectorEnvironment,
	startConsoleConnector,
	validConsoleUrl,
} from "@rolebook/console-connector";
import { generateSigningKeyPair } from "@rolebook/console-protocol";

// The packed connector on Node, with no console to reach: the all-or-none environment contract,
// URL policy, and the in-memory state store. Nothing here opens a socket.
assert.deepEqual(
	[...CONNECTOR_ENVIRONMENT_VARIABLES],
	[
		"ROLEBOOK_CONSOLE_URL",
		"ROLEBOOK_ENVIRONMENT_ID",
		"ROLEBOOK_SERVICE_KEY",
		"ROLEBOOK_SIGNING_KEYS",
	],
);
assert.deepEqual(parseConnectorEnvironment({}), { enabled: false });
const secret = "runtime-service-key-value";
assert.throws(
	() => parseConnectorEnvironment({ ROLEBOOK_SERVICE_KEY: secret }),
	(error) => error instanceof TypeError && !error.message.includes(secret),
);
const key = await generateSigningKeyPair();
const enabled = parseConnectorEnvironment({
	ROLEBOOK_CONSOLE_URL: "wss://console.example.test/connect",
	ROLEBOOK_ENVIRONMENT_ID: "env-runtime",
	ROLEBOOK_SERVICE_KEY: secret,
	ROLEBOOK_SIGNING_KEYS: key.publicKey,
});
assert.equal(enabled.enabled, true);
assert.deepEqual(enabled.signingKeys, [{ kid: key.kid, publicKey: key.publicKey }]);
assert.equal(validConsoleUrl("wss://console.example.test/connect"), true);
assert.equal(validConsoleUrl("ws://console.example.test/connect"), false);

const store = createMemoryConnectorStateStore({ environmentId: "env-runtime" });
const first = "a".repeat(64);
const admit = (commandId, seq, payloadHash = first) =>
	store.admitCommand({
		tenantId: "t-1",
		commandId,
		seq,
		payloadHash,
		resourceType: "project",
		resourceId: "p-1",
		expiresAt: 1_000_000,
	});
assert.equal(await store.highestCommittedSeq(), 0);
assert.equal(await admit("c-1", 3), "admitted");
// The command ID stays bound to the first command; a lower sequence is not admitted.
assert.equal(await admit("c-1", 3, "b".repeat(64)), "exists");
assert.equal(await admit("c-0", 2), "stale");
// Exactly one executor starts it, once.
const own = { commandId: "c-1", payloadHash: first };
assert.equal(await store.transition({ ...own, from: ["pending"], to: "started" }), true);
assert.equal(await store.transition({ ...own, from: ["pending"], to: "started" }), false);
await store.completeReceipt({ ...own, sharingRevision: "r-1" });
await store.completeReceipt({ ...own, sharingRevision: "r-2" });
assert.equal((await store.readReceipt("c-1")).outcome, "r-1");
assert.equal(await store.highestCommittedSeq(), 3);

// Disabled: nothing is built and nothing connects.
let built = false;
assert.equal(
	startConsoleConnector({
		env: {},
		sharing: { forTenant: () => ({}) },
		consolePrincipal: { type: "service", id: "console" },
		isTenantEnabled: () => false,
		schema: {},
		state: () => {
			built = true;
			return store;
		},
	}),
	undefined,
);
assert.equal(built, false);
console.log(
	JSON.stringify({ consoleConnector: import.meta.resolve("@rolebook/console-connector") }),
);
