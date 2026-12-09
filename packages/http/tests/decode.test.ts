import { expect, test } from "bun:test";
import {
	decodeRequestBody,
	isSharingOperation,
	OPERATION_KEYS,
	SHARING_OPERATIONS,
} from "../src/index.js";

const dropped = {
	tenantId: "tenant_a",
	actor: { type: "user", id: "owner" },
	context: {},
	extra: 1,
};

test("rejects values that are not JSON objects", () => {
	for (const body of [null, [], 1, "x", true]) {
		const decoded = decodeRequestBody("sharing.authorize", body);
		expect(decoded).toEqual({
			ok: false,
			issues: [{ path: "", message: "must be a JSON object" }],
		});
	}
});

test("copies documented keys and drops everything else", () => {
	const bodies = {
		"sharing.authorize": { resource: { type: "project", id: "project_1" }, action: "read" },
		"sharing.permissions": { resource: { type: "project", id: "project_1" } },
		"sharing.describeInheritedAccess": { resource: { type: "project", id: "project_1" } },
		"sharing.describeAccess": { resource: { type: "project", id: "project_1" } },
		"sharing.describeAccessDetails": { resource: { type: "project", id: "project_1" } },
		"sharing.listAccessible": { type: "project", action: "read", limit: null, cursor: null },
		"sharing.auditHistory": {
			resource: { type: "project", id: "project_1" },
			limit: 10,
			cursor: null,
		},
		"sharing.execute": { command: { kind: "revokeMember" } },
		"sharing.executeIfUnchanged": {
			command: { kind: "revokeMember" },
			expectedSharingRevision: "4",
		},
		"sharing.explain": {
			resource: { type: "project", id: "project_1" },
			action: "read",
			subject: { type: "user", id: "viewer" },
			field: "title",
		},
	} as const;
	for (const operation of SHARING_OPERATIONS) {
		if (!Object.hasOwn(bodies, operation)) {
			expect(decodeRequestBody(operation, dropped).ok).toBe(false);
			continue;
		}
		const decoded = decodeRequestBody(operation, {
			...bodies[operation as keyof typeof bodies],
			...dropped,
		});
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) continue;
		expect(Object.keys(decoded.input)).toEqual([...OPERATION_KEYS[operation]]);
		for (const key of ["tenantId", "actor", "context", "extra"] as const) {
			expect(Object.hasOwn(decoded.input, key)).toBe(false);
		}
		expect(Object.isFrozen(decoded.input)).toBe(true);
	}
	const authorize = decodeRequestBody("sharing.authorize", {
		resource: { type: "project", id: "project_1" },
	});
	expect(authorize.ok).toBe(true);
	if (authorize.ok) expect(Object.hasOwn(authorize.input, "action")).toBe(false);
	const listed = decodeRequestBody("sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: null,
		cursor: null,
	});
	expect(listed.ok && listed.input.limit).toBeNull();
	expect(listed.ok && listed.input.cursor).toBeNull();
});

test("revives command dates and leaves everything else untouched", () => {
	const expiresAt = "2025-06-01T00:00:00.000Z";
	const membershipExpiresAt = "2025-03-01T00:00:00.000Z";
	const grant = decodeRequestBody("sharing.execute", {
		command: { kind: "grantRole", expiresAt },
	});
	expect(grant.ok).toBe(true);
	if (!grant.ok) return;
	const granted = grant.input.command as { expiresAt: Date };
	expect(granted.expiresAt).toBeInstanceOf(Date);
	expect(granted.expiresAt.getTime()).toBe(Date.parse(expiresAt));

	const change = decodeRequestBody("sharing.execute", {
		command: { kind: "changeRole", expiresAt: null },
	});
	expect(change.ok && (change.input.command as { expiresAt: null }).expiresAt).toBeNull();

	const absent = decodeRequestBody("sharing.execute", { command: { kind: "changeRole" } });
	expect(absent.ok && Object.hasOwn(absent.input.command as object, "expiresAt")).toBe(false);

	const issued = decodeRequestBody("sharing.execute", {
		command: { kind: "issueInvitation", expiresAt, membershipExpiresAt },
	});
	expect(issued.ok).toBe(true);
	if (!issued.ok) return;
	const invitation = issued.input.command as { expiresAt: Date; membershipExpiresAt: Date };
	expect(invitation.expiresAt.getTime()).toBe(Date.parse(expiresAt));
	expect(invitation.membershipExpiresAt.getTime()).toBe(Date.parse(membershipExpiresAt));

	for (const value of [
		"2025-01-01",
		"tomorrow",
		"Invalid Date",
		"2025-01-01T00:00:00.000000Z",
		"2025-02-30T00:00:00.000Z",
		"2025-01-01T24:00:00.000Z",
	]) {
		const decoded = decodeRequestBody("sharing.execute", { command: { expiresAt: value } });
		expect(decoded.ok && (decoded.input.command as { expiresAt: string }).expiresAt).toBe(value);
	}
	const numeric = decodeRequestBody("sharing.execute", { command: { expiresAt: 5 } });
	expect(numeric.ok && (numeric.input.command as { expiresAt: number }).expiresAt).toBe(5);

	const polluted = JSON.parse('{"kind":"grantRole","__proto__":{"admin":true}}') as {
		kind: string;
	};
	const revived = decodeRequestBody("sharing.execute", { command: polluted });
	expect(revived.ok).toBe(true);
	if (!revived.ok) return;
	expect(Object.getPrototypeOf(revived.input.command)).toBe(Object.prototype);
	expect(Object.hasOwn(revived.input.command as object, "__proto__")).toBe(true);

	for (const command of [null, 1, "x", ["grantRole"]]) {
		const decoded = decodeRequestBody("sharing.execute", { command });
		expect(decoded.ok && decoded.input.command).toBe(command);
	}
});

test("recognises operation names", () => {
	expect(isSharingOperation("sharing.authorize")).toBe(true);
	expect(isSharingOperation("sharing.nope")).toBe(false);
});
