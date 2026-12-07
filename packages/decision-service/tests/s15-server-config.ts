import { randomBytes } from "node:crypto";
import type { DecisionServerModuleConfig } from "../src/server/index.js";
import { documentObject, FakeClock, fakeVerifier, p1, POLICY_BYTES, PROFILE } from "./helpers.js";

// A demonstration configuration module for `runDecisionServer` tests, loaded through the default
// dynamic import. The verifier and authority are the test-only doubles from `helpers.ts`.

const clock = new FakeClock();

const config: DecisionServerModuleConfig = {
	service: {
		clock,
		randomBytes: (length) => new Uint8Array(randomBytes(length)),
		credentialVerifier: fakeVerifier(),
		initialRegistry: {
			grants: [
				{
					credentialId: "cred-alice",
					actorId: "svc-alice",
					scopeId: "acme",
					operations: ["check", "check_batch"],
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
						load: async (input) => ({
							kind: "complete",
							bytes: p1(documentObject(input, {}, clock)),
						}),
					},
					maxFactAgeMs: 5000,
				},
			],
		},
	},
	server: { maxInFlight: 8 },
};

export default config;
