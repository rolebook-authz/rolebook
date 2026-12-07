import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useMonotonicClock } from "../src/grant-clock.js";
import {
	type ApprovalStore,
	createApprovals,
	createGuardedAuthorizer,
	createGuardrails,
	createMemoryApprovalStore,
} from "../src/index.js";
import {
	alice,
	assignment,
	authorizer,
	bob,
	platform,
	prodDeploys,
	service,
	set,
} from "./support.js";

const deploy = { permission: "service:deploy", resource: service("production") } as const;
const binding = { subject: alice, principals: [platform], assignments: [assignment(alice)] };
const shortGrants = createGuardrails(
	set({
		...prodDeploys,
		effect: {
			type: "requireApproval",
			approvers: [bob],
			requestTtlSeconds: 900,
			grantTtlSeconds: 60,
		},
	}),
);

describe("the load note covers the whole lookup", () => {
	test("a grant that expires while the store lists it never counts", async () => {
		let mono = 0;
		const restore = useMonotonicClock(() => mono);
		try {
			let storeNow = new Date("2026-11-05T10:00:00.000Z");
			const store = createMemoryApprovalStore({ clock: () => storeNow });
			const approvals = createApprovals({ store, guardrails: shortGrants, tenant: "acme" });
			const decision = createGuardedAuthorizer(authorizer, shortGrants).bind(binding).check(deploy);
			const [request] = await approvals.request({ decision });
			await approvals.approve({ requestId: request?.id as string, actor: { subject: bob } });
			storeNow = new Date("2026-11-05T10:00:30.000Z");
			// The list is slow: a minute passes, on the store's clock and this process's, while it runs.
			const slow: ApprovalStore = {
				...store,
				list: async (query) => {
					const rows = await store.list(query);
					storeNow = new Date("2026-11-05T10:01:30.000Z");
					mono += 60_000;
					return rows;
				},
			};
			const loaded = await createApprovals({
				store: slow,
				guardrails: shortGrants,
				tenant: "acme",
			}).grantsFor(alice);
			expect(loaded).toHaveLength(1);
			const behind = createGuardedAuthorizer(authorizer, shortGrants, {
				clock: () => new Date("2026-11-05T09:55:00.000Z"),
			}).bind(binding);
			expect(behind.check(deploy, { grants: loaded }).code).toBe("APPROVAL_REQUIRED");
		} finally {
			restore();
		}
	});
});

describe("the grant budget", () => {
	test("exhausted by the last row still fails the check closed", () => {
		// Each row costs 183 nodes. 358 rows fit in the budget of 65,536; the 359th, the last,
		// exhausts it.
		const rows = (count: number) =>
			Array.from({ length: count }, () => ({
				requestId: "r",
				ancestors: Array.from({ length: 60 }, () => ({ type: "t", id: "x" })),
			}));
		const decide = (count: number) =>
			createGuardrails(set(prodDeploys)).decide({
				decision: { allowed: true, code: "ALLOWED", reason: "", permission: "service:deploy" },
				subject: alice,
				principals: [platform],
				resource: service("production"),
				context: {},
				grants: rows(count) as never,
			}).code;
		expect(decide(358)).toBe("APPROVAL_REQUIRED");
		expect(decide(359)).toBe("GUARDRAIL_ERROR");
	});
});

describe("two copies of the package in one process", () => {
	test("share the grant notes, so a grant loaded by one counts in the other", async () => {
		// A second, separate copy of every module, as a second install of the package would be.
		const directory = mkdtempSync(join(tmpdir(), "guardrails-copy-"));
		const source = join(import.meta.dir, "../src");
		for (const file of readdirSync(source)) copyFileSync(join(source, file), join(directory, file));
		try {
			const other = (await import(join(directory, "index.ts"))) as typeof import("../src/index.js");
			expect(other.createGuardrails).not.toBe(createGuardrails);
			const store = createMemoryApprovalStore();
			const approvals = createApprovals({ store, guardrails: shortGrants, tenant: "acme" });
			const decision = createGuardedAuthorizer(authorizer, shortGrants).bind(binding).check(deploy);
			const [request] = await approvals.request({ decision });
			await approvals.approve({ requestId: request?.id as string, actor: { subject: bob } });
			const loaded = await approvals.grantsFor(alice);
			const elsewhere = other.createGuardedAuthorizer(
				authorizer,
				other.createGuardrails(shortGrants.set),
			);
			expect(elsewhere.bind(binding).check(deploy, { grants: loaded }).code).toBe("APPROVED");
			// A copy of the grant still has no note in either.
			expect(
				elsewhere.bind(binding).check(deploy, { grants: loaded.map((grant) => ({ ...grant })) })
					.code,
			).toBe("APPROVAL_REQUIRED");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
