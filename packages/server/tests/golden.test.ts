import { expect, test } from "bun:test";
import { isValidResult, matchesSchema, type SharingOperation } from "@rolebook/http";
import { createFixture, invitee, project, project2, viewer } from "./fixture.js";
import { handlerFor, jsonBody, post } from "./harness.js";

function seal(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => seal(item));
	if (value !== null && typeof value === "object") {
		const copy: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (key === "nextCursor") {
				expect(typeof item).toBe("string");
				expect((item as string).length).toBeGreaterThan(0);
				copy[key] = "<sealed>";
			} else copy[key] = seal(item);
		}
		return copy;
	}
	return value;
}

async function golden(name: string, value: unknown): Promise<void> {
	const sealed = seal(value);
	const path = new URL(`./golden/${name}.json`, import.meta.url);
	const text = `${JSON.stringify(sealed, null, "\t")}\n`;
	if (process.env.ROLEBOOK_UPDATE_GOLDEN === "1") {
		await Bun.write(path, text);
		return;
	}
	expect(sealed).toEqual(JSON.parse(await Bun.file(path).text()) as unknown);
}

test("golden responses follow the allow-lists", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const send = async (actor: string, operation: string, body: unknown) => {
		const response = await post(handler, actor, operation, body);
		const json = await jsonBody(response);
		// Every response the server sends must pass the strict contract check the clients apply.
		if (response.status === 200)
			expect(isValidResult(operation as SharingOperation, json)).toBe(true);
		else expect(matchesSchema("Error", json)).toBe(true);
		return { status: response.status, body: json };
	};

	await golden(
		"authorize.allowed",
		(await send("owner", "sharing.authorize", { resource: project, action: "read" })).body,
	);
	await golden(
		"authorize.forbidden",
		(await send("editor", "sharing.authorize", { resource: project, action: "manage_members" }))
			.body,
	);
	await golden(
		"authorize.denied",
		(await send("outsider", "sharing.authorize", { resource: project, action: "read" })).body,
	);
	await golden(
		"permissions.editor",
		(await send("editor", "sharing.permissions", { resource: project })).body,
	);
	await golden(
		"permissions.denied",
		(await send("outsider", "sharing.permissions", { resource: project })).body,
	);

	const invitation = {
		command: {
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
			expiresAt: "2025-01-08T00:00:00.000Z",
			membershipExpiresAt: "2025-03-01T00:00:00.000Z",
			idempotencyKey: "k-issue",
		},
	};
	await golden(
		"execute.issueInvitation",
		(await send("owner", "sharing.execute", invitation)).body,
	);
	await golden(
		"execute.issueInvitation.replay",
		(await send("owner", "sharing.execute", invitation)).body,
	);
	await golden(
		"execute.grantRole",
		(
			await send("owner", "sharing.execute", {
				command: {
					kind: "grantRole",
					resource: project2,
					subject: invitee,
					role: "viewer",
					idempotencyKey: "k-grant",
				},
			})
		).body,
	);
	await golden(
		"execute.denied",
		(
			await send("outsider", "sharing.execute", {
				command: {
					kind: "revokeMember",
					resource: project,
					subject: viewer,
					idempotencyKey: "k-deny",
				},
			})
		).body,
	);
	await golden(
		"describeAccess.owner",
		(await send("owner", "sharing.describeAccess", { resource: project })).body,
	);
	await golden(
		"describeAccess.denied",
		(await send("outsider", "sharing.describeAccess", { resource: project })).body,
	);
	const first = await send("owner", "sharing.listAccessible", {
		type: "project",
		action: "read",
		limit: 1,
	});
	await golden("listAccessible.first", first.body);
	const cursor = (first.body as { nextCursor?: string }).nextCursor;
	await golden(
		"listAccessible.second",
		(
			await send("owner", "sharing.listAccessible", {
				type: "project",
				action: "read",
				limit: 1,
				cursor,
			})
		).body,
	);
	await golden(
		"auditHistory.owner",
		(await send("owner", "sharing.auditHistory", { resource: project, limit: 100 })).body,
	);
	await golden(
		"error.invalidCursor",
		await send("owner", "sharing.listAccessible", {
			type: "project",
			action: "read",
			limit: 1,
			cursor: "nope",
		}),
	);
	await golden(
		"error.auditLimit",
		await send("owner", "sharing.auditHistory", { resource: project, limit: 0 }),
	);
});
