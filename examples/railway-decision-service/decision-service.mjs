// Private sandbox only. The caller represents one synthetic user in a fixed workspace.
import { randomBytes, timingSafeEqual } from "node:crypto";

const token = process.env.ROLEBOOK_DEMO_TOKEN;
if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Missing or invalid demo token");
const expected = Buffer.from(`Bearer ${token}`);
const identity = { credentialId: "demo-client", actorId: "demo-app" };
const subject = { type: "user", id: "alice" };
const workspace = { type: "workspace", id: "demo" };
const profile = "rolebook-demo/static/v1";
const policy = {
	version: "4.0.0",
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "update"] },
	},
	roles: {
		viewer: { scope: "workspace", rules: [{ effect: "allow", permission: "project:read" }] },
	},
};
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));

async function load(input) {
	if (input.resource.type !== "project" || input.resource.id !== "atlas") {
		return { kind: "not_found" };
	}
	return {
		kind: "complete",
		bytes: encode({
			authorityProfileId: profile,
			scopeId: "demo",
			modelId: "main",
			policyGeneration: "v1",
			policyDigest: input.policyDigest,
			observedAtMs: Date.now(),
			sourceRevision: "demo-1",
			complete: true,
			binding: {
				subject,
				assignments: [
					{ subject, role: "viewer", scope: { resource: workspace, appliesTo: "descendants" } },
				],
			},
			resource: { ref: { type: "project", id: "atlas" }, ancestors: [workspace], attributes: {} },
		}),
	};
}

export default {
	service: {
		clock: { wallNowMs: Date.now, monotonicNowMs: () => performance.now() },
		randomBytes: (length) => new Uint8Array(randomBytes(length)),
		credentialVerifier: {
			async verify({ authorization }) {
				const actual = Buffer.from(authorization ?? "");
				return actual.length === expected.length && timingSafeEqual(actual, expected)
					? { ...identity }
					: null;
			},
		},
		initialRegistry: {
			grants: [
				{
					...identity,
					scopeId: "demo",
					operations: ["check"],
					subjectSelector: { kind: "bound", subject },
				},
			],
			scopes: [
				{
					scopeId: "demo",
					generation: "demo-1",
					modelId: "main",
					policyGeneration: "v1",
					policyP1: encode(policy),
					authorityProfileId: profile,
					provider: { load },
					maxFactAgeMs: 5000,
				},
			],
		},
	},
	server: { maxInFlight: 8 },
};
