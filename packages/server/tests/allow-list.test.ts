import { expect, test } from "bun:test";
import { createFixture, invitee, owner, project, project2, viewer } from "./fixture.js";
import { handlerFor, jsonBody, post } from "./harness.js";

function walk(
	value: unknown,
	visit: (value: unknown, key: string | undefined) => void,
	key?: string,
): void {
	visit(value, key);
	if (Array.isArray(value)) {
		for (const item of value) walk(item, visit);
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const [child, item] of Object.entries(value)) walk(item, visit, child);
	}
}

test("responses expose only the allow-listed fields", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	for (const [actor, action] of [
		["owner", "read"],
		["editor", "manage_members"],
		["outsider", "read"],
	] as const) {
		const body = await jsonBody(
			await post(handler, actor, "sharing.authorize", { resource: project, action }),
		);
		expect(Object.hasOwn(body, "decision")).toBe(false);
	}
	const permissions = await jsonBody(
		await post(handler, "editor", "sharing.permissions", { resource: project }),
	);
	const decisions = (
		permissions.permissions as { decisions: Record<string, Record<string, unknown>> }
	).decisions;
	for (const decision of Object.values(decisions))
		expect(Object.keys(decision)).toEqual(["allowed"]);

	const invitation = {
		command: {
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: "2025-01-08T00:00:00.000Z",
			idempotencyKey: "allow-issue",
		},
	};
	const issued = await jsonBody(await post(handler, "owner", "sharing.execute", invitation));
	expect(typeof (issued.invitation as { token: string }).token).toBe("string");
	const replay = await jsonBody(await post(handler, "owner", "sharing.execute", invitation));
	expect(Object.hasOwn(replay, "invitation")).toBe(false);

	const described = await jsonBody(
		await post(handler, "owner", "sharing.describeAccess", { resource: project }),
	);
	const digests: string[] = [];
	walk(described, (_value, key) => {
		if (key === "tokenDigest") digests.push(key);
	});
	expect(digests).toEqual([]);

	await post(handler, "owner", "sharing.execute", {
		command: {
			kind: "grantRole",
			resource: project2,
			subject: invitee,
			role: "viewer",
			idempotencyKey: "allow-grant",
		},
	});
	const listed = await jsonBody(
		await post(handler, "owner", "sharing.listAccessible", {
			type: "project",
			action: "read",
			limit: 10,
		}),
	);
	for (const resource of listed.resources as readonly Record<string, unknown>[]) {
		expect(Object.hasOwn(resource, "snapshot")).toBe(false);
	}
	const history = await jsonBody(
		await post(handler, "owner", "sharing.auditHistory", { resource: project, limit: 100 }),
	);
	const events = (history.page as { events: readonly Record<string, unknown>[] }).events;
	for (const event of events) expect(Object.hasOwn(event, "idempotencyKey")).toBe(false);
	expect(owner.id).toBe("owner");
	expect(viewer.id).toBe("viewer");
});
