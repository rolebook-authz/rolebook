import { expect, test } from "bun:test";
import { createFixture, invitee, owner, project2 } from "./fixture.js";
import { handlerFor, jsonBody, post } from "./harness.js";

const command = (key: string) => ({
	kind: "grantRole",
	resource: project2,
	subject: invitee,
	role: "viewer",
	idempotencyKey: key,
});

async function revisionOf(fixture: ReturnType<typeof createFixture>): Promise<string> {
	const described = await fixture.sharing
		.forTenant(fixture.context(owner))
		.describeAccess({ resource: project2 });
	if (!described.ok) throw new Error("project_2 is not readable");
	return described.access.sharingRevision;
}

async function members(fixture: ReturnType<typeof createFixture>): Promise<string[]> {
	const described = await fixture.sharing
		.forTenant(fixture.context(owner))
		.describeAccess({ resource: project2 });
	return described.ok ? described.access.members.map((member) => member.subject.id) : [];
}

test("sharing.executeIfUnchanged applies at the expected revision and refuses a moved one", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const read = await revisionOf(fixture);
	const applied = await post(handler, "owner", "sharing.executeIfUnchanged", {
		command: command("http-current"),
		expectedSharingRevision: read,
	});
	expect(applied.status).toBe(200);
	const body = await jsonBody(applied);
	expect(body).toMatchObject({ ok: true, code: "APPLIED" });
	expect(body.sharingRevision).not.toBe(read);
	const stale = await post(handler, "owner", "sharing.executeIfUnchanged", {
		command: { ...command("http-stale"), subject: { type: "user", id: "viewer" } },
		expectedSharingRevision: read,
	});
	expect(stale.status).toBe(200);
	expect(await jsonBody(stale)).toEqual({ ok: false, code: "SHARING_REVISION_CHANGED" });
	expect(await members(fixture)).toEqual(["invitee"]);
});

test("a precondition is never dropped: misplaced or missing ones are transport refusals", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const read = await revisionOf(fixture);
	for (const [operation, body, path] of [
		// Inside an ordinary command, where an older server would ignore it.
		[
			"sharing.execute",
			{ command: { ...command("in-plain"), expectedSharingRevision: read } },
			"command.expectedSharingRevision",
		],
		["sharing.executeIfUnchanged", { command: command("missing") }, "expectedSharingRevision"],
		[
			"sharing.executeIfUnchanged",
			{
				command: { ...command("inside"), expectedSharingRevision: read },
				expectedSharingRevision: read,
			},
			"command.expectedSharingRevision",
		],
		["sharing.executeIfUnchanged", { command: [], expectedSharingRevision: read }, "command"],
		["sharing.executeIfUnchanged", { expectedSharingRevision: read }, "command"],
	] as const) {
		const response = await post(handler, "owner", operation, body);
		expect({ operation, path, status: response.status }).toEqual({ operation, path, status: 400 });
		expect(await jsonBody(response)).toMatchObject({
			error: { code: "INVALID_REQUEST", issues: [{ path }] },
		});
	}
	expect(await members(fixture)).toEqual([]);
	expect(await revisionOf(fixture)).toBe(read);
});

test("a malformed expected revision is a closed domain refusal, never an unconditional write", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	for (const expectedSharingRevision of [null, "", 4, "x".repeat(129), { revision: "1" }]) {
		const response = await post(handler, "owner", "sharing.executeIfUnchanged", {
			command: command(`malformed-${JSON.stringify(expectedSharingRevision)}`),
			expectedSharingRevision,
		});
		expect(response.status).toBe(200);
		expect(await jsonBody(response)).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	}
	expect(await members(fixture)).toEqual([]);
});

test("an unconditional sharing.execute is unchanged", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const response = await post(handler, "owner", "sharing.execute", { command: command("plain") });
	expect(await jsonBody(response)).toMatchObject({ ok: true, code: "APPLIED" });
	const replay = await post(handler, "owner", "sharing.execute", { command: command("plain") });
	expect(await jsonBody(replay)).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
	// A non-object command still reaches the library's own refusal, as before.
	const odd = await post(handler, "owner", "sharing.execute", { command: "grantRole" });
	expect(odd.status).toBe(200);
	expect(await jsonBody(odd)).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
});

test("tenancy is the session's: another tenant's actor cannot learn or use the revision", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const read = await revisionOf(fixture);
	for (const expectedSharingRevision of [read, "999"]) {
		const response = await post(handler, "outsider", "sharing.executeIfUnchanged", {
			command: command(`outsider-${expectedSharingRevision}`),
			expectedSharingRevision,
		});
		expect(await jsonBody(response)).toEqual({ ok: false, code: "NOT_TENANT_MEMBER" });
	}
	const anonymous = await post(handler, "nobody", "sharing.executeIfUnchanged", {
		command: command("anonymous"),
		expectedSharingRevision: read,
	});
	expect(anonymous.status).toBe(401);
	expect(await members(fixture)).toEqual([]);
});

test("a field the command does not declare is refused, never dropped", async () => {
	const fixture = createFixture();
	const handler = handlerFor(fixture);
	const read = await revisionOf(fixture);
	for (const [operation, body, path] of [
		// A misspelled restriction: dropping it would make the grant permanent.
		[
			"sharing.execute",
			{ command: { ...command("typo"), expires_at: "2099-01-01T00:00:00.000Z" } },
			"command.expires_at",
		],
		[
			"sharing.executeIfUnchanged",
			{
				command: { ...command("typo-2"), expiresAT: "2099-01-01T00:00:00.000Z" },
				expectedSharingRevision: read,
			},
			"command.expiresAT",
		],
		[
			"sharing.execute",
			{
				command: {
					kind: "issueInvitation",
					resource: project2,
					recipient: { type: "subject", subject: invitee },
					role: "viewer",
					expiresAt: "2099-01-01T00:00:00.000Z",
					membershipExpiresAT: "2099-01-02T00:00:00.000Z",
					idempotencyKey: "typo-3",
				},
			},
			"command.membershipExpiresAT",
		],
	] as const) {
		const response = await post(handler, "owner", operation, body);
		expect({ path, status: response.status }).toEqual({ path, status: 400 });
		expect(await jsonBody(response)).toMatchObject({
			error: { code: "INVALID_REQUEST", issues: [{ path }] },
		});
	}
	expect(await members(fixture)).toEqual([]);
	// The declared spelling still applies.
	const applied = await post(handler, "owner", "sharing.execute", {
		command: { ...command("declared"), expiresAt: "2099-01-01T00:00:00.000Z" },
	});
	expect(await jsonBody(applied)).toMatchObject({ ok: true, code: "APPLIED" });
});

test("leave binds the session actor and refuses an explicit target before applying", async () => {
	const fixture = createFixture({ allowLeave: true });
	const handler = handlerFor(fixture);
	await post(handler, "owner", "sharing.execute", { command: command("grant-first") });
	const leave = { kind: "leave", resource: project2, idempotencyKey: "leave" };
	const forged = await post(handler, "viewer", "sharing.execute", {
		command: { ...leave, subject: invitee },
	});
	expect(forged.status).toBe(400);
	expect(await jsonBody(forged)).toMatchObject({
		error: { code: "INVALID_REQUEST", issues: [{ path: "command.subject" }] },
	});
	expect(await members(fixture)).toEqual(["invitee"]);
	const body = { command: leave, expectedSharingRevision: await revisionOf(fixture) };
	for (const code of ["APPLIED", "ALREADY_APPLIED"]) {
		const response = await post(handler, "invitee", "sharing.executeIfUnchanged", body);
		expect(await jsonBody(response)).toMatchObject({ ok: true, code });
	}
	expect(await members(fixture)).toEqual([]);
	const history = await post(handler, "owner", "sharing.auditHistory", {
		resource: project2,
		limit: 10,
	});
	expect(await jsonBody(history)).toMatchObject({
		page: {
			events: expect.arrayContaining([
				expect.objectContaining({ action: "member.left", actor: invitee, subject: invitee }),
			]),
		},
	});
});
