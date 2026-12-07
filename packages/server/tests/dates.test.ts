import { expect, test } from "bun:test";
import { createFixture, editor, invitee, project, project2 } from "./fixture.js";
import { handlerFor, jsonBody, post } from "./harness.js";

async function memberExpiry(
	handler: (request: Request) => Promise<Response>,
	resource: { readonly type: string; readonly id: string },
	id: string,
): Promise<string | undefined> {
	const described = await jsonBody(
		await post(handler, "owner", "sharing.describeAccess", { resource }),
	);
	const members = (
		described.access as { members: { subject: { id: string }; expiresAt?: string }[] }
	).members;
	return members.find((member) => member.subject.id === id)?.expiresAt;
}

test("grantRole round-trips expiresAt and replays", async () => {
	const handler = handlerFor(createFixture());
	const expiresAt = "2025-06-01T00:00:00.000Z";
	const body = {
		command: {
			kind: "grantRole",
			resource: project2,
			subject: invitee,
			role: "viewer",
			expiresAt,
			idempotencyKey: "grant-exp",
		},
	};
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"APPLIED",
	);
	expect(await memberExpiry(handler, project2, invitee.id)).toBe(expiresAt);
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"ALREADY_APPLIED",
	);
});

test("changeRole with a Date replaces the expiry", async () => {
	const handler = handlerFor(createFixture());
	const expiresAt = "2025-07-01T00:00:00.000Z";
	const body = {
		command: {
			kind: "changeRole",
			resource: project,
			subject: editor,
			role: "editor",
			expiresAt,
			idempotencyKey: "change-date",
		},
	};
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"APPLIED",
	);
	expect(await memberExpiry(handler, project, editor.id)).toBe(expiresAt);
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"ALREADY_APPLIED",
	);
});

test("changeRole with null clears the expiry", async () => {
	const handler = handlerFor(createFixture());
	const body = {
		command: {
			kind: "changeRole",
			resource: project,
			subject: editor,
			role: "editor",
			expiresAt: null,
			idempotencyKey: "change-null",
		},
	};
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"APPLIED",
	);
	expect(await memberExpiry(handler, project, editor.id)).toBeUndefined();
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"ALREADY_APPLIED",
	);
});

test("changeRole without expiresAt keeps the stored expiry", async () => {
	const handler = handlerFor(createFixture());
	const body = {
		command: {
			kind: "changeRole",
			resource: project,
			subject: editor,
			role: "viewer",
			idempotencyKey: "change-keep",
		},
	};
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"APPLIED",
	);
	expect(await memberExpiry(handler, project, editor.id)).toBe("2025-02-01T00:00:00.000Z");
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", body))).code).toBe(
		"ALREADY_APPLIED",
	);
});

test("issueInvitation round-trips both expiries and accept uses the token", async () => {
	const handler = handlerFor(createFixture());
	const issue = {
		command: {
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
			expiresAt: "2025-01-08T00:00:00.000Z",
			membershipExpiresAt: "2025-03-01T00:00:00.000Z",
			idempotencyKey: "issue-dates",
		},
	};
	const issued = await jsonBody(await post(handler, "owner", "sharing.execute", issue));
	expect(issued.code).toBe("APPLIED");
	const token = (issued.invitation as { token: string }).token;
	expect((await jsonBody(await post(handler, "owner", "sharing.execute", issue))).code).toBe(
		"ALREADY_APPLIED",
	);
	const accept = {
		command: {
			kind: "acceptInvitation",
			resource: project,
			token,
			idempotencyKey: "accept-dates",
		},
	};
	expect((await jsonBody(await post(handler, "invitee", "sharing.execute", accept))).code).toBe(
		"APPLIED",
	);
	expect(await memberExpiry(handler, project, invitee.id)).toBe("2025-03-01T00:00:00.000Z");
	expect((await jsonBody(await post(handler, "invitee", "sharing.execute", accept))).code).toBe(
		"ALREADY_APPLIED",
	);
});

test("a non-RFC 3339 expiry is the same domain result as in-process", async () => {
	const handler = handlerFor(createFixture());
	const grant = await jsonBody(
		await post(handler, "owner", "sharing.execute", {
			command: {
				kind: "grantRole",
				resource: project2,
				subject: invitee,
				role: "viewer",
				expiresAt: "2025-01-01",
				idempotencyKey: "grant-bad",
			},
		}),
	);
	expect(grant).toEqual({ ok: false, code: "MEMBERSHIP_EXPIRY_INVALID" });
	const invitation = await jsonBody(
		await post(handler, "owner", "sharing.execute", {
			command: {
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "email", email: "invitee@example.test" },
				role: "viewer",
				expiresAt: "Invalid Date",
				idempotencyKey: "issue-bad",
			},
		}),
	);
	expect(invitation).toEqual({ ok: false, code: "INVITATION_EXPIRED" });
});

test("an impossible calendar expiry is refused, not rolled over to a later date", async () => {
	const handler = handlerFor(createFixture());
	for (const [index, expiresAt] of [
		"2025-02-30T00:00:00.000Z",
		"2025-06-01T24:00:00.000Z",
	].entries()) {
		const grant = await jsonBody(
			await post(handler, "owner", "sharing.execute", {
				command: {
					kind: "grantRole",
					resource: project2,
					subject: invitee,
					role: "viewer",
					expiresAt,
					idempotencyKey: `grant-impossible-${index}`,
				},
			}),
		);
		expect(grant).toEqual({ ok: false, code: "MEMBERSHIP_EXPIRY_INVALID" });
	}
	expect(await memberExpiry(handler, project2, invitee.id)).toBeUndefined();
});
