/** A root grant is never issued under evidence that ended while its parties were being checked. */
import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	agentRunRootPreview,
	createDelegationGrantService,
	type IssueInput,
} from "../src/delegated-grant-service.js";
import { createDelegationGrantModel } from "../src/delegated-grants.js";
import { createDelegationFactRegistry } from "../src/delegation-fact-registry.js";
import { createMemoryDelegationGrantStore } from "../src/memory-grant-store.js";

const NOW = 1_800_000_000_000;
const policy = definePolicy({
	version: "v1",
	resources: { doc: { actions: ["read"] } },
	roles: { viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
});
const operation = { profile: "check", permission: "doc:read" } as const;

test("issuing a root grant judges expiry after eligibility and incarnations", async () => {
	const clock = { now: NOW };
	const store = createMemoryDelegationGrantStore(() => clock.now);
	const service = createDelegationGrantService({
		receivingAudience: "docs-api",
		registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
		model: createDelegationGrantModel({ delegableOperations: [operation] }),
	});
	const issue = (slow: "eligible" | "resolveAnchor", earliest: number, preview = false) => {
		clock.now = NOW;
		const pass = (step: string) => {
			if (step === slow) clock.now = NOW + 5;
		};
		return store.transaction(async (session) => {
			const input: IssueInput = {
				session,
				tenantId: "t1",
				trustedActor: { type: "user", id: "alice" },
				dispatch: { mode: "direct" },
				expiry: { earliest },
				policy,
				eligible: async () => {
					pass("eligible");
					return true;
				},
				resolveAnchor: async () => {
					pass("resolveAnchor");
					return { incarnationId: "inc" };
				},
				request: {
					delegate: { type: "agent", id: "writer" },
					audience: "docs-api",
					maxOnwardHops: 0,
					bounds: {
						operations: [{ ...operation, fields: { resourceWide: true } }],
						modes: ["check"],
						anchors: [
							{ resource: { type: "doc", id: "one" }, incarnationId: "inc", appliesTo: "self" },
						],
						notBefore: 0,
						expiresAt: NOW + 1_000,
					},
				},
			};
			return preview ? agentRunRootPreview(service)?.(input) : service.issueRoot(input);
		});
	};
	for (const slow of ["eligible", "resolveAnchor"] as const) {
		for (const preview of [true, false])
			expect(await issue(slow, NOW + 5, preview)).toMatchObject({ ok: false, code: "REFUSED" });
		expect(await issue(slow, NOW + 6, true)).toEqual({ ok: true });
	}
	expect(store.auditEvents()).toEqual([]);
	expect(await issue("eligible", NOW + 6)).toMatchObject({ ok: true });
	expect(store.auditEvents()).toHaveLength(1);
});
