# Sharing routes

The actor and the tenant come from the session in `tenantFor`. Read the body once in `bodyOf`.

`readProject` and `updateProject` are the pattern for replacing core checks on existing routes. Owners and members who were granted access can read and change the record.

Every command answers `{ ok, code }` with status 200. Malformed input is 400.

The client creates one `Idempotency-Key` (at most 100 characters) per user action. For commands that take dates (`expiresAt` on grant, change role, and invite), the client chooses the date once in that same action. It resends both unchanged on retry. The server never computes a date from the clock for a command, because the date is part of the command's fingerprint: a recomputed date with the same key answers `CONFLICT`. An invitation's `expiresAt` must be at most 30 days ahead (the default `maxInvitationTtlMs`), or the command answers `INVITATION_EXPIRED`.

`inviteToProject` hands the token to the app's delivery only on `APPLIED` (the only answer that carries it; a replay answers `ALREADY_APPLIED` without it and needs no delivery) and never puts it in a response. If delivery fails after the invitation committed, revoke that invitation with the derived key `<key>.revoke` and check the result. Only an `ok` revoke (`APPLIED` or `ALREADY_APPLIED`) answers `INVITATION_NOT_DELIVERED`. The client then starts a new action with a new key and a new date, because resending the old key would only replay the revoked invitation. Any other revoke result (a denial, `CONFLICT`) answers `INVITATION_DELIVERY_FAILED_PENDING` with the `invitationId`. The invitation is still pending though nobody holds its token. The client tells the user that an owner or invitation manager must revoke it from the share dialog before inviting again. Neither answer contains the token.

An empty page with `exhausted: false` is not the end. `InvalidCursorError` and `AccessibleListingError` answer 400. `AccessListingUnavailableError` (no consistent page could be read; see the skill's list-route condition) with one of its eight known reasons answers 503 with a fixed message and that reason, never the error's message, and is not an internal error. The route reads the reason once and sends the value it checked. An unknown reason, or one that cannot be read, is unexpected and propagates (500), so no unchecked value reaches the response. Anything else propagates (500). `execute()` retries revision conflicts itself, and a `CONFLICT` result is final.

```ts file=authz/routes.ts
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	type AccessListingUnavailableReason,
	InvalidCursorError,
} from "@rolebook/sharing";
import { sharing } from "./sharing-module";

type Body = Readonly<Record<string, unknown>>;
type MemberRole = "editor" | "viewer";

// Actor and tenant come from the session only; nothing in the body can change them.
async function tenantFor(request: Request) {
	const session = await getSession(request);
	if (!session) return undefined;
	const tenant = sharing.forTenant({
		tenantId: session.tenantId,
		actor: { type: "user", id: session.userId },
	});
	return { session, tenant };
}

// The client makes one key per user action and resends it unchanged on retry.
// At most 100 characters, so the server can derive a follow-up key from it.
function idempotencyKeyOf(request: Request) {
	const key = request.headers.get("Idempotency-Key");
	return key && key.length <= 100 ? key : undefined;
}

// Read the body once; every field is then taken from this copy.
async function bodyOf(request: Request): Promise<Body> {
	const body: unknown = await request.json().catch(() => undefined);
	return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Body) : {};
}

function text(body: Body, key: string) {
	const value = body[key];
	return typeof value === "string" && value !== "" ? value : undefined;
}

function role(body: Body): MemberRole | undefined {
	const value = body.role;
	return value === "editor" || value === "viewer" ? value : undefined;
}

// An end date chosen once by the client for this action and resent unchanged on retry.
// `null` means "no end date" where the command allows it; a missing key means "not given".
function date(body: Body, key: string): Date | null | undefined | false {
	const value = body[key];
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") return false;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? false : parsed;
}

const unauthorized = () => Response.json({ error: "Unauthorized" }, { status: 401 });
const notFound = () => Response.json({ error: "Not found" }, { status: 404 });
const badRequest = (error: string) => Response.json({ error }, { status: 400 });
const outcome = (result: { readonly ok: boolean; readonly code: string }) =>
	Response.json({ ok: result.ok, code: result.code });

// Replaces the setup skill's core check for shared types: owners and members are now authorized.
export async function readProject(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const decision = await context.tenant.authorize({
		resource: { type: "project", id: projectId },
		action: "read",
	});
	if (!decision.allowed) return notFound();
	const row = await loadProjectRow({ tenantId: context.session.tenantId, id: projectId });
	if (!row) return notFound();
	return Response.json({ id: row.id, title: row.title, status: row.status });
}

export async function updateProject(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const title = text(await bodyOf(request), "title");
	if (!title) return badRequest("title required");
	const decision = await context.tenant.authorize({
		resource: { type: "project", id: projectId },
		action: "update",
	});
	if (!decision.allowed) return notFound();
	await updateProjectTitle({ tenantId: context.session.tenantId, id: projectId, title });
	return Response.json({ ok: true });
}

export async function shareProject(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const body = await bodyOf(request);
	const userId = text(body, "userId");
	const memberRole = role(body);
	const expiresAt = date(body, "expiresAt");
	if (!userId || !memberRole || expiresAt === false || expiresAt === null) {
		return badRequest("userId, role and an optional expiresAt required");
	}
	const result = await context.tenant.execute({
		kind: "grantRole",
		resource: { type: "project", id: projectId },
		subject: { type: "user", id: userId },
		role: memberRole,
		...(expiresAt ? { expiresAt } : {}),
		idempotencyKey,
	});
	return outcome(result);
}

export async function changeProjectRole(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const body = await bodyOf(request);
	const userId = text(body, "userId");
	const memberRole = role(body);
	const expiresAt = date(body, "expiresAt");
	if (!userId || !memberRole || expiresAt === false) {
		return badRequest("userId, role and an optional expiresAt required");
	}
	const result = await context.tenant.execute({
		kind: "changeRole",
		resource: { type: "project", id: projectId },
		subject: { type: "user", id: userId },
		role: memberRole,
		...(expiresAt === undefined ? {} : { expiresAt }),
		idempotencyKey,
	});
	return outcome(result);
}

export async function unshareProject(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const userId = text(await bodyOf(request), "userId");
	if (!userId) return badRequest("userId required");
	const result = await context.tenant.execute({
		kind: "revokeMember",
		resource: { type: "project", id: projectId },
		subject: { type: "user", id: userId },
		idempotencyKey,
	});
	return outcome(result);
}

export async function transferProject(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const body = await bodyOf(request);
	const userId = text(body, "userId");
	const formerOwnerRole = body.formerOwnerRole === undefined ? undefined : role({ role: body.formerOwnerRole });
	if (!userId || (body.formerOwnerRole !== undefined && !formerOwnerRole)) {
		return badRequest("userId and an optional formerOwnerRole required");
	}
	const result = await context.tenant.execute({
		kind: "transferOwnership",
		resource: { type: "project", id: projectId },
		to: { type: "user", id: userId },
		...(formerOwnerRole ? { formerOwnerRole } : {}),
		idempotencyKey,
	});
	return outcome(result);
}

// Subject-bound invitation. The client sends the expiry with the key, so a retry is identical.
// The token goes to the recipient only, never into a response.
export async function inviteToProject(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const body = await bodyOf(request);
	const userId = text(body, "userId");
	const memberRole = role(body);
	const expiresAt = date(body, "expiresAt");
	if (!userId || !memberRole || !expiresAt) return badRequest("userId, role and expiresAt required");
	const resource = { type: "project", id: projectId } as const;
	const result = await context.tenant.execute({
		kind: "issueInvitation",
		resource,
		recipient: { type: "subject", subject: { type: "user", id: userId } },
		role: memberRole,
		expiresAt,
		idempotencyKey,
	});
	// Only the first APPLIED answer carries the token; a replay never does, and needs no delivery.
	if (!result.ok || result.code !== "APPLIED" || !result.invitation) return outcome(result);
	const { id: invitationId, token } = result.invitation;
	try {
		await deliverInvitation({
			tenantId: context.session.tenantId,
			projectId,
			invitationId,
			recipientUserId: userId,
			token,
		});
	} catch (error) {
		// Nobody can use the lost token, but revoke it so the dialog does not list it as pending.
		console.error("Invitation delivery failed", { invitationId, error });
		const revoked = await context.tenant.execute({
			kind: "revokeInvitation",
			resource,
			invitationId,
			idempotencyKey: `${idempotencyKey}.revoke`,
		});
		if (revoked.ok) return Response.json({ ok: false, code: "INVITATION_NOT_DELIVERED" });
		// The revoke did not apply: the invitation is still pending. Say so; the owner must revoke it.
		return Response.json({ ok: false, code: "INVITATION_DELIVERY_FAILED_PENDING", invitationId });
	}
	return Response.json({ ok: true, code: result.code, invitationId });
}

export async function revokeProjectInvitation(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const invitationId = text(await bodyOf(request), "invitationId");
	if (!invitationId) return badRequest("invitationId required");
	const result = await context.tenant.execute({
		kind: "revokeInvitation",
		resource: { type: "project", id: projectId },
		invitationId,
		idempotencyKey,
	});
	return outcome(result);
}

export async function acceptProjectInvitation(request: Request, projectId: string) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	const idempotencyKey = idempotencyKeyOf(request);
	if (!idempotencyKey) return badRequest("Idempotency-Key required");
	const token = text(await bodyOf(request), "token");
	if (!token) return badRequest("token required");
	const result = await context.tenant.execute({
		kind: "acceptInvitation",
		resource: { type: "project", id: projectId },
		token,
		idempotencyKey,
	});
	return outcome(result);
}

/** The reasons a listing refusal may report: exactly the exported union, checked by the compiler. */
const LISTING_REASONS = {
	capability_missing: true,
	identity_evidence_missing: true,
	policy_evidence_missing: true,
	unrepresentable_identity: true,
	expiry_crossed: true,
	session_expired: true,
	snapshot_unavailable: true,
	changed: true,
} satisfies Record<AccessListingUnavailableReason, true>;

export async function listProjects(request: Request, cursor: string | undefined) {
	const context = await tenantFor(request);
	if (!context) return unauthorized();
	try {
		const page = await context.tenant.listAccessible({
			type: "project",
			action: "read",
			limit: 50,
			...(cursor === undefined ? {} : { cursor }),
		});
		return Response.json({
			ids: page.resources.map((entry) => entry.resource.id),
			nextCursor: page.nextCursor ?? null,
			exhausted: page.exhausted,
		});
	} catch (error) {
		if (error instanceof InvalidCursorError || error instanceof AccessibleListingError) {
			return badRequest(error.code);
		}
		// No consistent page: a typed refusal, not a fault, and the user's access is unknown, so never
		// answer an empty list. Read `reason` once and send only that value, and only when it is a
		// known reason; any other refusal is unexpected and propagates.
		if (error instanceof AccessListingUnavailableError) {
			const reason: unknown = error.reason;
			if (typeof reason === "string" && Object.hasOwn(LISTING_REASONS, reason)) {
				return Response.json({ error: "Listing unavailable", reason }, { status: 503 });
			}
		}
		throw error;
	}
}
```
