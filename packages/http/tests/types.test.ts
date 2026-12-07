import { expect, test } from "bun:test";
import type {
	WireAccessMember,
	WireAuditEvent,
	WireMutationResult,
	WireOwnership,
	WirePendingInvitation,
} from "../src/index.js";

test("wire dates are strings", () => {
	const createdAt: WireAccessMember["createdAt"] = "2025-01-01T00:00:00.000Z";
	const ownedAt: WireOwnership["createdAt"] = "2025-01-01T00:00:00.000Z";
	const expiresAt: WirePendingInvitation["expiresAt"] = "2025-01-01T00:00:00.000Z";
	const occurredAt: WireAuditEvent["occurredAt"] = "2025-01-01T00:00:00.000Z";
	const applied: WireMutationResult = {
		ok: true,
		code: "ALREADY_APPLIED",
		sharingRevision: "1",
	};
	expect(createdAt).toBe("2025-01-01T00:00:00.000Z");
	expect(ownedAt).toBe(createdAt);
	expect(expiresAt).toBe(createdAt);
	expect(occurredAt).toBe(createdAt);
	expect(applied.code).toBe("ALREADY_APPLIED");
	// @ts-expect-error wire dates are RFC 3339 strings
	const badMember: WireAccessMember["createdAt"] = new Date();
	// @ts-expect-error wire dates are RFC 3339 strings
	const badOwner: WireOwnership["createdAt"] = new Date();
	// @ts-expect-error wire dates are RFC 3339 strings
	const badInvitation: WirePendingInvitation["expiresAt"] = new Date();
	// @ts-expect-error wire dates are RFC 3339 strings
	const badEvent: WireAuditEvent["occurredAt"] = new Date();
	const badReplay: WireMutationResult = {
		ok: true,
		code: "ALREADY_APPLIED",
		sharingRevision: "2",
		// @ts-expect-error an idempotent replay carries no invitation
		invitation: { id: "i", token: "t" },
	};
	expect(badMember).toBeInstanceOf(Date);
	expect(badOwner).toBeInstanceOf(Date);
	expect(badInvitation).toBeInstanceOf(Date);
	expect(badEvent).toBeInstanceOf(Date);
	expect(badReplay.code).toBe("ALREADY_APPLIED");
	expect(true).toBe(true);
});
