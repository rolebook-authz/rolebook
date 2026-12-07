// Test-only configuration module for the container smoke test (`container-smoke.sh`). It is
// mounted read-only at /app/config and loaded by the image's entry point. The verifier is a fixed
// token table and the authority is in memory: neither is a production verifier or authority
// adapter. It imports nothing outside Node, so it runs against the image's own node_modules.
//
// `ROLEBOOK_FIXTURE_LISTENER` selects the listener the module configures (no TLS environment
// variables are set, so the module alone decides the scheme):
//   unset or `http` - plain HTTP;
//   `tls`           - TLS from `server.tls` (throwaway test PEMs, mounted at /app/tls or read
//                     from `ROLEBOOK_FIXTURE_TLS_DIR`);
//   `mtls`          - TLS from `server.tls` with client certificates required.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const PROFILE = "rolebook-test/memory-authority/v1";
const encoder = new TextEncoder();
const p1 = (value) => encoder.encode(JSON.stringify(value));

// The same policy as the service tests (tests/helpers.ts).
const POLICY = {
	version: "4.0.0",
	resources: {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["read", "update"] },
		project: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		workspace_editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update", fields: ["title"] },
				{ effect: "allow", permission: "project:delete" },
				{
					effect: "deny",
					permission: "project:delete",
					where: { fact: "resource.archived", operator: "equals", value: true },
				},
			],
		},
		workspace_blocked: {
			scope: "workspace",
			rules: [{ effect: "deny", permission: "project:read" }],
		},
	},
};

// `client.token` from sdks/conformance/decision-service-v1.json.
const IDENTITIES = new Map([
	["Bearer conformance-token", { credentialId: "cred-conformance", actorId: "svc-conformance" }],
]);

const WS1 = { type: "workspace", id: "ws1" };
const ORG1 = { type: "organization", id: "org1" };

/** A complete authority document: the subject edits workspace ws1, which holds every resource. */
function document(input) {
	return {
		authorityProfileId: PROFILE,
		scopeId: input.scopeId,
		modelId: input.modelId,
		policyGeneration: input.policyGeneration,
		policyDigest: input.policyDigest,
		observedAtMs: Date.now(),
		sourceRevision: "rev-container-fixture",
		complete: true,
		binding: {
			subject: { ...input.subject },
			assignments: [
				{
					subject: { ...input.subject },
					role: "workspace_editor",
					scope: { resource: { ...WS1 }, appliesTo: "descendants" },
				},
			],
		},
		resource: {
			ref: { ...input.resource },
			ancestors: [WS1, ORG1],
			attributes: { archived: false },
		},
	};
}

function tls(listener) {
	if (listener === undefined || listener === "" || listener === "http") return undefined;
	const directory = process.env.ROLEBOOK_FIXTURE_TLS_DIR || "/app/tls";
	const pem = (name) => readFileSync(`${directory}/${name}`, "utf8");
	if (listener === "tls") return { key: pem("server.key"), cert: pem("server.pem") };
	if (listener === "mtls")
		return {
			key: pem("server.key"),
			cert: pem("server.pem"),
			ca: pem("ca.pem"),
			requestCert: true,
		};
	throw new TypeError("ROLEBOOK_FIXTURE_LISTENER must be http, tls or mtls");
}

const serverTls = tls(process.env.ROLEBOOK_FIXTURE_LISTENER);

export default {
	service: {
		clock: { wallNowMs: () => Date.now(), monotonicNowMs: () => performance.now() },
		randomBytes: (length) => new Uint8Array(randomBytes(length)),
		credentialVerifier: {
			verify: async (input) => {
				const identity =
					input.authorization === undefined ? undefined : IDENTITIES.get(input.authorization);
				return identity === undefined ? null : { ...identity };
			},
		},
		initialRegistry: {
			grants: [
				{
					credentialId: "cred-conformance",
					actorId: "svc-conformance",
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
					policyP1: p1(POLICY),
					authorityProfileId: PROFILE,
					provider: {
						load: async (input) => ({ kind: "complete", bytes: p1(document(input)) }),
					},
					maxFactAgeMs: 5000,
				},
			],
		},
	},
	server: { maxInFlight: 8, ...(serverTls === undefined ? {} : { tls: serverTls }) },
};
