import { expect, test } from "bun:test";
import type { SharingResourceConfigurations } from "@rolebook/sharing";
import type {
	ClientAccessDescriptionResult,
	ClientAccessMember,
	ClientAuditEvent,
	ClientOwnership,
	ClientPendingInvitation,
	SharingClient,
} from "../src/index.js";

test("client dates are Date values", () => {
	const createdAt: ClientAccessMember["createdAt"] = new Date("2025-01-01T00:00:00.000Z");
	const expiresAt: ClientPendingInvitation["expiresAt"] = new Date("2025-01-08T00:00:00.000Z");
	const ownedAt: ClientOwnership["createdAt"] = new Date("2025-01-01T00:00:00.000Z");
	const occurredAt: ClientAuditEvent["occurredAt"] = new Date("2025-01-01T00:00:00.000Z");
	type Describe = SharingClient<SharingResourceConfigurations>["describeAccess"];
	const described: Promise<ClientAccessDescriptionResult> = null as unknown as ReturnType<Describe>;
	expect(createdAt).toBeInstanceOf(Date);
	expect(expiresAt).toBeInstanceOf(Date);
	expect(ownedAt).toBeInstanceOf(Date);
	expect(occurredAt).toBeInstanceOf(Date);
	expect(described).toBeDefined();
	// @ts-expect-error client dates are Date instances
	const badMember: ClientAccessMember["createdAt"] = "2025-01-01T00:00:00.000Z";
	// @ts-expect-error client dates are Date instances
	const badInvitation: ClientPendingInvitation["expiresAt"] = "2025-01-08T00:00:00.000Z";
	// @ts-expect-error client dates are Date instances
	const badOwner: ClientOwnership["createdAt"] = "2025-01-01T00:00:00.000Z";
	// @ts-expect-error client dates are Date instances
	const badEvent: ClientAuditEvent["occurredAt"] = "2025-01-01T00:00:00.000Z";
	expect(String(badMember)).toBe("2025-01-01T00:00:00.000Z");
	expect(String(badInvitation)).toBe("2025-01-08T00:00:00.000Z");
	expect(String(badOwner)).toBe("2025-01-01T00:00:00.000Z");
	expect(String(badEvent)).toBe("2025-01-01T00:00:00.000Z");
});
