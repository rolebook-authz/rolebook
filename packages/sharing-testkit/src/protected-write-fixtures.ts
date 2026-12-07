import { definePolicy } from "@rolebook/core";

/** ROLEBOOK-66: one canonical document-update model for protected-write adapters. */
export const protectedWritePolicy = definePolicy({
	version: "protected-write-fixture-v1",
	resources: { document: { actions: ["update"] } },
	roles: {
		editor: { scope: "document", rules: [{ effect: "allow", permission: "document:update" }] },
		blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:update" }] },
		title_editor: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:update", fields: ["title"] }],
		},
	},
});

/** Resource-wide raw SQL must never be admitted by a field-only grant. */
export const protectedWriteDecisionFixtures = Object.freeze([
	{ id: "PW-ALLOW", roles: ["editor"], scopeId: "document-a", allowed: true },
	{ id: "PW-NO-GRANT", roles: [], scopeId: "document-a", allowed: false },
	{ id: "PW-DENY-WINS", roles: ["editor", "blocked"], scopeId: "document-a", allowed: false },
	{ id: "PW-WRONG-RESOURCE", roles: ["editor"], scopeId: "document-b", allowed: false },
	{ id: "PW-FIELD-ONLY", roles: ["title_editor"], scopeId: "document-a", allowed: false },
] as const);

/** Admission requirements for the later full protected-write integration, not passed claims. */
export const protectedWriteHistoryRequirements = Object.freeze([
	"completed revoke before new snapshot denies",
	"completed grant before new snapshot allows",
	"write before revoke may commit in a valid serial order",
	"concurrent sharing-path revision bump conflicts with seal",
	"expiry at or before advancing seal clock aborts",
	"failed seal rolls business, receipt, audit and outbox back together",
	"same intent key and different payload conflicts",
	"lost commit acknowledgement requires receipt reconciliation",
	"resource delete and recreate cannot reuse prior-incarnation authority",
	"policy and custom-role changes conflict with declared authority fences",
] as const);
