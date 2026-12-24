import { expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";

const snippets = `${import.meta.dir}/../.snippets/rolebook-mount-api/authz`;
const clientSnippet = `${snippets}/sharing-client.ts`;

const members: Record<string, string[]> = { w1: ["alice", "bob", "carol"], w2: ["alice"] };
const eligible = (tenantId: string, id: string) => (members[tenantId] ?? []).includes(id);
const g = globalThis as Record<string, unknown>;
g.getSession = async (request: Request) => {
	const user = request.headers.get("x-user");
	return user ? { userId: user, tenantId: request.headers.get("x-tenant") ?? "w1" } : null;
};

const policy = definePolicy({
	version: "1.0.0",
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
const allEligible = (tenantId: string, subjects: readonly { type: string; id: string }[]) =>
	subjects.every((subject) => subject.type === "user" && eligible(tenantId, subject.id));
const adapter = createMemorySharingAdapter({
	fenceEligibleSubjects: ({ tenantId, subjects }) => allEligible(tenantId, subjects),
	// Strict listing pages read the same in-process eligibility as evidence; nothing in it expires.
	readEligibleSubjects: ({ tenantId, subjects }) => ({
		eligible: allEligible(tenantId, subjects),
		expiryDependencies: [],
	}),
});
adapter.seed({
	tenantId: "w1",
	resourceId: "p1",
	resource: trustedResource({ type: "project", id: "p1" }, [{ type: "workspace", id: "w1" }]),
	owner: { type: "user", id: "alice" },
});
const principalOf = ({
	tenantId,
	subject,
}: {
	readonly tenantId: string;
	readonly subject: { readonly type: string; readonly id: string };
}) => ({
	eligible: subject.type === "user" && eligible(tenantId, subject.id),
	subject: { type: subject.type, id: subject.id },
	tenantScope: { type: "workspace", id: tenantId },
	assignments: [],
});
const identity: TenantIdentityAdapter = {
	resolvePrincipal: async (input) => principalOf(input),
	// In-process identity state: a strict memory page captures it synchronously in its opening turn.
	capturePagePrincipal: (input) => ({ principal: principalOf(input), expiryDependencies: [] }),
	matchesInvitationRecipient: async ({ principal, recipient }) =>
		principal.eligible === true &&
		recipient.type === "subject" &&
		recipient.subject.type === principal.subject.type &&
		recipient.subject.id === principal.subject.id,
};
const sharing = createSharing({
	definition: defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { editor: "project_editor", viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read", update: "project:update" },
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
				},
				adapter,
			},
		},
	}),
	identity,
	invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
});
mock.module(`${snippets}/sharing-module.ts`, () => ({ sharing }));
const { default: app } = await import(`${snippets}/hono-sharing.ts`);
const { POST } = await import(`${snippets}/next-sharing-route.ts`);

const project = { type: "project", id: "p1" } as const;
const call = (
	operation: string,
	body: unknown,
	options: {
		user?: string;
		tenant?: string;
		method?: string;
		headers?: Record<string, string>;
	} = {},
) =>
	app.request(`/api/sharing/v1/${operation}`, {
		method: options.method ?? "POST",
		headers: {
			"content-type": "application/json",
			...(options.user ? { "x-user": options.user } : {}),
			...(options.tenant ? { "x-tenant": options.tenant } : {}),
			...options.headers,
		},
		...(options.method === "GET" ? {} : { body: JSON.stringify(body) }),
	}) as Promise<Response>;
const read = async (response: Response) => {
	const text = await response.text();
	return { status: response.status, text, body: JSON.parse(text) };
};
const grant = (user: string, key?: string) => ({
	command: {
		kind: "grantRole",
		resource: project,
		subject: { type: "user", id: user },
		role: "viewer",
		...(key === undefined ? {} : { idempotencyKey: key }),
	},
});

test("session, origin, method and operation checks", async () => {
	expect((await read(await call("sharing.describeAccess", { resource: project }))).body).toEqual({
		error: { code: "UNAUTHENTICATED", message: "No authenticated tenant context" },
	});
	const crossSite = await read(
		await call(
			"sharing.describeAccess",
			{ resource: project },
			{ user: "alice", headers: { origin: "https://evil.example" } },
		),
	);
	expect(crossSite.status).toBe(403);
	expect(crossSite.body.error.code).toBe("CSRF");
	expect(
		(await call("sharing.describeAccess", undefined, { user: "alice", method: "GET" })).status,
	).toBe(405);
	expect((await call("sharing.nope", {}, { user: "alice" })).status).toBe(404);
	const described = await read(
		await call("sharing.describeAccess", { resource: project }, { user: "alice" }),
	);
	expect(described.status).toBe(200);
	expect(described.body.access.owner.subject).toEqual({ type: "user", id: "alice" });
});

test("commands run as the session actor and replay by key", async () => {
	expect((await read(await call("sharing.execute", grant("bob"), { user: "alice" }))).body).toEqual(
		{
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		},
	);
	const applied = await read(await call("sharing.execute", grant("bob", "m1"), { user: "alice" }));
	expect(applied.body.ok).toBe(true);
	expect(applied.body.code).toBe("APPLIED");
	const replayed = await read(await call("sharing.execute", grant("bob", "m1"), { user: "alice" }));
	expect(replayed.body.code).toBe("ALREADY_APPLIED");
	const forged = { ...grant("carol", "m2"), actor: { type: "user", id: "alice" }, tenantId: "w1" };
	const refused = await read(await call("sharing.execute", forged, { user: "bob" }));
	expect(refused.body.ok).toBe(false);
	for (const field of ["actor", "expires_at"]) {
		const { command } = grant("carol", "m3");
		const undeclared = await read(
			await call("sharing.execute", { command: { ...command, [field]: "x" } }, { user: "alice" }),
		);
		expect(undeclared.status).toBe(400);
		expect(undeclared.body.error).toMatchObject({
			code: "INVALID_REQUEST",
			issues: [{ path: `command.${field}` }],
		});
	}
	const details = await read(
		await call("sharing.describeAccessDetails", { resource: project }, { user: "alice" }),
	);
	expect(details.body.access.inherited).toEqual([]);
	expect(JSON.stringify(details.body)).not.toContain("carol");
	expect((await call("sharing.delegated.check", {}, { user: "alice" })).status).toBe(404);
	const otherTenant = await read(
		await call("sharing.describeAccess", { resource: project }, { user: "alice", tenant: "w2" }),
	);
	expect(otherTenant.body).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	const decided = await read(
		await call("sharing.authorize", { resource: project, action: "read" }, { user: "bob" }),
	);
	expect(decided.body).toEqual({ allowed: true, code: "ALLOWED" });
});

test("invitations are refused through the API and no token leaves", async () => {
	const invite = {
		command: {
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: { type: "user", id: "carol" } },
			role: "viewer",
			expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			idempotencyKey: "m3",
		},
	};
	const answer = await read(await call("sharing.execute", invite, { user: "alice" }));
	expect(answer.body).toEqual({ ok: false, code: "FORBIDDEN" });
	expect(answer.text).not.toContain("token");
	const access = await sharing
		.forTenant({ tenantId: "w1", actor: { type: "user", id: "alice" } })
		.describeAccess({ resource: project });
	expect(access.ok && access.access.invitations?.length).toBe(0);
});

test("the Next.js handlers answer the same way", async () => {
	const response = await POST(
		new Request("http://app/api/sharing/v1/sharing.permissions", {
			method: "POST",
			headers: { "content-type": "application/json", "x-user": "alice" },
			body: JSON.stringify({ resource: project }),
		}),
	);
	const body = await response.json();
	expect(body.permissions.allowed.update).toBe(true);
	expect(body.permissions.decisions.update).toEqual({ allowed: true });
});

test.skipIf(!existsSync(clientSnippet))("the typed client sends one key per action", async () => {
	const client = await import(clientSnippet);
	let user: string | undefined = "alice";
	const realFetch = globalThis.fetch;
	globalThis.fetch = ((input: string, init: RequestInit) => {
		const headers = new Headers(init.headers);
		if (user) headers.set("x-user", user);
		return app.request(String(input), { ...init, headers });
	}) as typeof fetch;
	try {
		const action = client.grantAction({ projectId: "p1", userId: "carol", role: "viewer" });
		expect(await client.send(action)).toBe("APPLIED");
		expect(await client.send(action)).toBe("ALREADY_APPLIED");
		expect(await client.projectControls("p1")).toEqual({ read: true, update: true });
		const page = await client.projectPage("not-a-cursor");
		expect(page.resources).toEqual([{ resource: project }]);
		user = undefined;
		expect(await client.send(action)).toBe("SIGN_IN");
	} finally {
		globalThis.fetch = realFetch;
	}
});
