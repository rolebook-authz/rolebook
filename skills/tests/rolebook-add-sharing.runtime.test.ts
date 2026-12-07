import { expect, mock, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createMemorySharingAdapter,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";

const snippets = `${import.meta.dir}/../.snippets/rolebook-add-sharing/authz`;
process.env.SHARING_INVITATION_KEY = generateInvitationTokenKey();
process.env.SHARING_LISTING_CURSOR_KEY = generateListingCursorKey();

const members: Record<string, string[]> = {
	w1: ["alice", "bob", "carol", "dave"],
	w2: ["alice", "mallory"],
};
const eligible = (tenantId: string, id: string) => (members[tenantId] ?? []).includes(id);
const titles = new Map<string, string>([["w1/p1", "Plan"]]);
const delivered: { token: string; recipientUserId: string }[] = [];
let failDelivery = false;
let beforeFailing: (() => Promise<void>) | undefined;
// Chosen once per user action by the client and resent unchanged on retry (at most 30 days ahead).
const inAWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const g = globalThis as Record<string, unknown>;
g.getSession = async (request: Request) => {
	const user = request.headers.get("x-user");
	return user ? { userId: user, tenantId: request.headers.get("x-tenant") ?? "w1" } : null;
};
g.loadProjectRow = async ({ tenantId, id }: { tenantId: string; id: string }) => {
	const title = titles.get(`${tenantId}/${id}`);
	return title === undefined
		? undefined
		: { id, workspace_id: tenantId, owner_id: "alice", status: "draft", title };
};
g.updateProjectTitle = async (input: { tenantId: string; id: string; title: string }) => {
	titles.set(`${input.tenantId}/${input.id}`, input.title);
};
g.deliverInvitation = async (input: { token: string; recipientUserId: string }) => {
	if (failDelivery) {
		await beforeFailing?.();
		throw new Error("mail is down");
	}
	delivered.push(input);
};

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
	resource: trustedResource({ type: "project", id: "p1" }, [{ type: "workspace", id: "w1" }], {
		ownerId: "alice",
		status: "draft",
	}),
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
// Mutable so one test can remove the page capture and stand in for provider wiring.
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
const { createProjectSharing } = await import(`${snippets}/sharing.ts`);
const realSharing = createProjectSharing(adapter, identity);
// The snippet's module exports this wrapper. Only the reason-getter test sets `throwFromListing`, so
// the route itself is the first and only reader of the refusal it throws; otherwise every call goes
// to the real instance unchanged.
let throwFromListing: unknown;
const sharing = {
	...realSharing,
	forTenant(context: Parameters<typeof realSharing.forTenant>[0]) {
		const tenant = realSharing.forTenant(context);
		if (throwFromListing === undefined) return tenant;
		const refusal = throwFromListing;
		return {
			...tenant,
			listAccessible: async () => {
				throw refusal;
			},
		};
	},
};
mock.module(`${snippets}/sharing-module.ts`, () => ({ sharing }));
const routes = await import(`${snippets}/routes.ts`);

const call = (user: string | null, body?: unknown, headers: Record<string, string> = {}) =>
	new Request("http://app/", {
		method: "POST",
		headers: {
			...(user ? { "x-user": user } : {}),
			"content-type": "application/json",
			...headers,
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
const read = async (response: Response) => {
	const text = await response.text();
	return { status: response.status, text, body: JSON.parse(text) };
};

test("grant, read, update, retry, revoke", async () => {
	expect((await routes.readProject(call("bob"), "p1")).status).toBe(404);
	const key1 = { "Idempotency-Key": "k1" };
	expect(
		(
			await read(
				await routes.shareProject(call("alice", { userId: "bob", role: "editor" }, key1), "p1"),
			)
		).body,
	).toEqual({
		ok: true,
		code: "APPLIED",
	});
	expect((await routes.readProject(call("bob"), "p1")).status).toBe(200);
	expect((await routes.updateProject(call("bob", { title: "New" }), "p1")).status).toBe(200);
	expect(titles.get("w1/p1")).toBe("New");
	expect(
		(
			await read(
				await routes.shareProject(call("alice", { userId: "bob", role: "editor" }, key1), "p1"),
			)
		).body.code,
	).toBe("ALREADY_APPLIED");
	const key2 = { "Idempotency-Key": "k2" };
	expect(
		(
			await read(
				await routes.unshareProject(call("alice", { userId: "bob", role: "editor" }, key2), "p1"),
			)
		).body.code,
	).toBe("APPLIED");
	expect((await routes.readProject(call("bob"), "p1")).status).toBe(404);
});

test("cross-tenant, forged actor, missing key, no session", async () => {
	expect(
		(await routes.readProject(call("alice", undefined, { "x-tenant": "w2" }), "p1")).status,
	).toBe(404);
	expect(
		(await routes.readProject(call("mallory", undefined, { "x-tenant": "w2" }), "p1")).status,
	).toBe(404);
	const forged = { userId: "carol", role: "editor", actor: { type: "user", id: "alice" } };
	const forgedResult = await read(
		await routes.shareProject(call("carol", forged, { "Idempotency-Key": "k3" }), "p1"),
	);
	expect(forgedResult.body.ok).toBe(false);
	expect((await routes.readProject(call("carol"), "p1")).status).toBe(404);
	expect(
		(await routes.shareProject(call("alice", { userId: "bob", role: "editor" }), "p1")).status,
	).toBe(400);
	expect((await routes.readProject(call(null), "p1")).status).toBe(401);
});

test("responses carry no decisions and no invitation token", async () => {
	const invitation = { userId: "carol", role: "viewer", expiresAt: inAWeek };
	const invited = await read(
		await routes.inviteToProject(call("alice", invitation, { "Idempotency-Key": "k4" }), "p1"),
	);
	expect(invited.body.ok).toBe(true);
	const retried = await read(
		await routes.inviteToProject(call("alice", invitation, { "Idempotency-Key": "k4" }), "p1"),
	);
	expect(retried.body).toEqual({ ok: true, code: "ALREADY_APPLIED" });
	expect(delivered.length).toBe(1);
	const token = delivered[0]?.token ?? "";
	expect(token.length).toBeGreaterThan(0);
	expect(invited.text).not.toContain(token);
	expect(invited.text).not.toContain("token");
	const accepted = await read(
		await routes.acceptProjectInvitation(
			call("carol", { token }, { "Idempotency-Key": "k5" }),
			"p1",
		),
	);
	expect(accepted.body.code).toBe("APPLIED");
	const opened = await read(await routes.readProject(call("carol"), "p1"));
	expect(opened.status).toBe(200);
	expect(opened.text).not.toContain("decision");
	expect((await read(await routes.listProjects(call("carol"), undefined))).body.ids).toEqual([
		"p1",
	]);
});

test("the list route answers a sanitized 503 when no consistent page can be read", async () => {
	// The same route, wiring and data, with the identity reduced to what a provider adapter offers:
	// no page evidence. The route must refuse, not list nothing and not fail as a 500.
	const capture = identity.capturePagePrincipal;
	delete (identity as { capturePagePrincipal?: unknown }).capturePagePrincipal;
	try {
		const refused = await read(await routes.listProjects(call("alice"), undefined));
		expect(refused.status).toBe(503);
		expect(refused.body).toEqual({
			error: "Listing unavailable",
			reason: "identity_evidence_missing",
		});
		// Request errors keep their own answer.
		const badCursor = await read(await routes.listProjects(call("alice"), "not-a-cursor"));
		expect(badCursor.status).toBe(400);
		expect((await routes.listProjects(call(null), undefined)).status).toBe(401);
	} finally {
		(identity as { capturePagePrincipal?: unknown }).capturePagePrincipal = capture;
	}
	// With the evidence back, the same route lists again.
	const listed = await read(await routes.listProjects(call("alice"), undefined));
	expect(listed.status).toBe(200);
	expect(listed.body.ids).toContain("p1");
});

test("the list route never reflects a listing refusal with an unknown reason", async () => {
	// A caller-constructed refusal whose reason is outside the known set is unexpected: the route
	// rethrows it (the framework's 500), and nothing of it reaches a response.
	const refusal = new AccessListingUnavailableError(
		"forged reason <script>" as ConstructorParameters<typeof AccessListingUnavailableError>[0],
	);
	// Thrown by the page capture, it reaches the listing as a refusal carrying that reason.
	const capture = identity.capturePagePrincipal;
	(identity as { capturePagePrincipal?: unknown }).capturePagePrincipal = () => {
		throw refusal;
	};
	try {
		const outcome = await routes.listProjects(call("alice"), undefined).then(
			(response: Response) => response,
			(error: unknown) => error,
		);
		expect(outcome).not.toBeInstanceOf(Response);
		expect(outcome).toBeInstanceOf(AccessListingUnavailableError);
		expect((outcome as { readonly reason: unknown }).reason).toBe("forged reason <script>");
	} finally {
		(identity as { capturePagePrincipal?: unknown }).capturePagePrincipal = capture;
	}
	// The real route still lists afterwards.
	const listed = await read(await routes.listProjects(call("alice"), undefined));
	expect(listed.status).toBe(200);
	expect(listed.body.ids).toContain("p1");
});

test("the list route reads a refusal's reason once: the value checked is the value sent", async () => {
	const changing = (first: string) => {
		const refusal = new AccessListingUnavailableError("session_expired");
		let reads = 0;
		Object.defineProperty(refusal, "reason", {
			get() {
				reads += 1;
				return reads === 1 ? first : "UNSAFE_REASON_SENTINEL";
			},
		});
		return { refusal, reads: () => reads };
	};
	try {
		// A known reason on the first read: sent as read, and never re-read.
		const known = changing("session_expired");
		throwFromListing = known.refusal;
		const refused = await read(await routes.listProjects(call("alice"), undefined));
		expect(refused.status).toBe(503);
		expect(refused.body).toEqual({ error: "Listing unavailable", reason: "session_expired" });
		expect(refused.text).not.toContain("UNSAFE_REASON_SENTINEL");
		expect(known.reads()).toBe(1);
		// An unknown reason on the first read: unexpected, rethrown, and no response at all.
		const unknown = changing("not a reason");
		throwFromListing = unknown.refusal;
		const outcome = await routes.listProjects(call("alice"), undefined).then(
			(response: Response) => response,
			(error: unknown) => error,
		);
		expect(outcome).toBe(unknown.refusal);
		expect(unknown.reads()).toBe(1);
		// An object reason that coerces to a known name is not a known reason: never reflected.
		const coercing = new AccessListingUnavailableError("session_expired");
		Object.defineProperty(coercing, "reason", {
			value: { toString: () => "session_expired", leaked: "UNSAFE_OBJECT_SENTINEL" },
		});
		throwFromListing = coercing;
		const objectOutcome = await routes.listProjects(call("alice"), undefined).then(
			(response: Response) => response,
			(error: unknown) => error,
		);
		expect(objectOutcome).toBe(coercing);
	} finally {
		throwFromListing = undefined;
	}
	const listed = await read(await routes.listProjects(call("alice"), undefined));
	expect(listed.status).toBe(200);
	expect(listed.body.ids).toContain("p1");
});

test("time-limited grants, role changes, transfer, and failed delivery", async () => {
	const until = { userId: "bob", role: "viewer", expiresAt: "2099-01-01T00:00:00.000Z" };
	expect(
		(await read(await routes.shareProject(call("alice", until, { "Idempotency-Key": "k6" }), "p1")))
			.body.code,
	).toBe("APPLIED");
	const toEditor = { userId: "bob", role: "editor", expiresAt: null };
	expect(
		(
			await read(
				await routes.changeProjectRole(call("alice", toEditor, { "Idempotency-Key": "k7" }), "p1"),
			)
		).body.code,
	).toBe("APPLIED");
	expect((await routes.updateProject(call("bob", { title: "Edited" }), "p1")).status).toBe(200);
	failDelivery = true;
	const lost = { userId: "dave", role: "editor", expiresAt: inAWeek };
	const notDelivered = await read(
		await routes.inviteToProject(call("alice", lost, { "Idempotency-Key": "k8" }), "p1"),
	);
	failDelivery = false;
	expect(notDelivered.body).toEqual({ ok: false, code: "INVITATION_NOT_DELIVERED" });
	expect(notDelivered.text).not.toContain("token");
	const access = await sharing
		.forTenant({ tenantId: "w1", actor: { type: "user", id: "alice" } })
		.describeAccess({ resource: { type: "project", id: "p1" } });
	expect(access.ok && access.access.invitations?.length).toBe(0);
	const transfer = { userId: "bob", formerOwnerRole: "viewer" };
	expect(
		(
			await read(
				await routes.transferProject(call("alice", transfer, { "Idempotency-Key": "k9" }), "p1"),
			)
		).body.code,
	).toBe("APPLIED");
	expect(
		(
			await read(
				await routes.shareProject(
					call("alice", { userId: "carol", role: "viewer" }, { "Idempotency-Key": "k10" }),
					"p1",
				),
			)
		).body.ok,
	).toBe(false);
	expect((await routes.readProject(call("alice"), "p1")).status).toBe(200);
});

test("a failed delivery whose revoke fails reports the invitation as still pending", async () => {
	adapter.seed({
		tenantId: "w1",
		resourceId: "p2",
		resource: trustedResource({ type: "project", id: "p2" }, [{ type: "workspace", id: "w1" }], {
			ownerId: "alice",
			status: "draft",
		}),
		owner: { type: "user", id: "alice" },
	});
	// While delivery runs, ownership moves away from alice, so her compensating revoke is refused.
	beforeFailing = async () => {
		await sharing.forTenant({ tenantId: "w1", actor: { type: "user", id: "alice" } }).execute({
			kind: "transferOwnership",
			resource: { type: "project", id: "p2" },
			to: { type: "user", id: "bob" },
			idempotencyKey: "k11",
		});
	};
	failDelivery = true;
	const pending = { userId: "dave", role: "viewer", expiresAt: inAWeek };
	const answer = await read(
		await routes.inviteToProject(call("alice", pending, { "Idempotency-Key": "k12" }), "p2"),
	);
	failDelivery = false;
	beforeFailing = undefined;
	expect(answer.body.ok).toBe(false);
	expect(answer.body.code).toBe("INVITATION_DELIVERY_FAILED_PENDING");
	expect(typeof answer.body.invitationId).toBe("string");
	expect(answer.text).not.toContain("token");
	const access = await sharing
		.forTenant({ tenantId: "w1", actor: { type: "user", id: "bob" } })
		.describeAccess({ resource: { type: "project", id: "p2" } });
	if (!access.ok) throw new Error("bob cannot inspect p2");
	expect(access.access.invitations?.map((invitation: { id: string }) => invitation.id)).toEqual([
		answer.body.invitationId,
	]);
});
