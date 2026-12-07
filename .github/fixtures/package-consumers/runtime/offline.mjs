import assert from "node:assert/strict";
import { createOfflineVerifier } from "@rolebook/offline";

// Test-only adapters: this proves the installed package refuses enforcement on
// an unqualified host. It does not qualify these adapters or a deployment.
const verifier = createOfflineVerifier({
	roots: [
		{
			rootId: "runtime-test-root",
			kid: "runtime-test-root-key",
			publicKey: new Uint8Array(32),
			issuer: "runtime-test-issuer",
			authorityScope: "runtime-test-scope",
			audience: "runtime-test-audience",
		},
	],
	clock: { now: () => undefined },
	state: {
		read: async () => "missing_bootstrap",
		finalize: async () => "state_lost",
		installLease: async () => "state_lost",
	},
	crypto: { verify: async () => false },
	qualification: "ui_only",
});

const result = await verifier.verifySnapshot(new Uint8Array(), {
	mode: "enforcement",
	rootId: "runtime-test-root",
	expectedIssuer: "runtime-test-issuer",
	expectedAudience: "runtime-test-audience",
	expectedScope: "runtime-test-scope",
});
assert.equal(result.kind, "no_decision");
assert.equal(result.reason, "host_not_qualified");
assert.equal(Object.hasOwn(result, "allowed"), false);
