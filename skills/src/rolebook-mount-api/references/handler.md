# The context and the API's sharing

`getSharingContext` is the only place the API learns who is calling. It reads the session and nothing else. The handler checks the path, the method, the origin and the content type before it calls `getContext`, and reads the body only after `getContext` returns.

`apiSharing` passes every operation through to the app's `sharing`, except that it answers `issueInvitation` with `FORBIDDEN`. The mounted API would otherwise answer the first `APPLIED` invitation with its token (security rule 18). Invitations stay on `inviteToProject` from `rolebook-add-sharing`, which hands the token to the app's delivery. Accepting and revoking invitations through the API is unchanged. It forwards `conditionalExecution` from the app's tenant, so conditional commands (`sharing.executeIfUnchanged`) keep working; without it the API answers them 404.

```ts file=authz/sharing-api.ts
import { createSharingHandler } from "@rolebook/server";
import type { ResourceSharing, TenantContext } from "@rolebook/sharing";
import { sharing } from "./sharing-module";

type ProjectResources = typeof sharing extends ResourceSharing<infer R> ? R : never;

export const SHARING_BASE_PATH = "/api/sharing";

// Tenant and actor come from the trusted session only. Never read the body here: the handler
// reads it after this returns. No session answers 401.
export async function getSharingContext(request: Request): Promise<TenantContext | undefined> {
	const session = await getSession(request);
	if (!session) return undefined;
	return { tenantId: session.tenantId, actor: { type: "user", id: session.userId } };
}

// Every operation goes to the app's sharing, except issueInvitation: the API would answer it with
// the invitation token. Invitations stay on the server route that delivers the token.
export const apiSharing: ResourceSharing<ProjectResources> = {
	forTenant(context) {
		const tenant = sharing.forTenant(context);
		return {
			authorize: (input) => tenant.authorize(input),
			permissions: (input) => tenant.permissions(input),
			describeAccess: (input) => tenant.describeAccess(input),
			listAccessible: (input) => tenant.listAccessible(input),
			listAccess: (input) => tenant.listAccess(input),
			auditHistory: (input) => tenant.auditHistory(input),
			explain: (input) => tenant.explain(input),
			execute: async (command) =>
				command.kind === "issueInvitation"
					? { ok: false, code: "FORBIDDEN" }
					: tenant.execute(command),
			// execute passes every other command unchanged, its expectedSharingRevision included, so
			// the API may serve sharing.executeIfUnchanged exactly when the app's sharing can.
			...(tenant.conditionalExecution ? { conditionalExecution: true as const } : {}),
		};
	},
};

// For a server without a framework adapter: mount this where the framework passes a web Request.
export const sharingHandler = createSharingHandler({
	basePath: SHARING_BASE_PATH,
	sharing: apiSharing,
	getContext: getSharingContext,
});
```

## Origins

A request with an `Origin` is allowed when it is the request's own origin, or is listed in `allowedOrigins` or `cors.origins`. `Origin: null` is refused. A request without `Origin` but with `Sec-Fetch-Site` is allowed only for `same-origin`. A request with neither header is allowed, so non-browser clients keep working. CORS headers are added only when `cors` is set and the request's `Origin` is in `cors.origins`.

```ts file=authz/sharing-api-cross-origin.ts
import { createSharingHandler } from "@rolebook/server";
import { apiSharing, getSharingContext, SHARING_BASE_PATH } from "./sharing-api";

// Only when the user agreed: a frontend on another origin that sends the session cookie.
export const crossOriginSharingHandler = createSharingHandler({
	basePath: SHARING_BASE_PATH,
	sharing: apiSharing,
	cors: { origins: ["https://app.example.com"], credentials: true },
	getContext: getSharingContext,
});

// Only when the user agreed that only browsers may call the API.
export async function getBrowserSharingContext(request: Request) {
	if (request.headers.get("Sec-Fetch-Site") === null) return undefined;
	return getSharingContext(request);
}
```

## Answers

A domain outcome is HTTP 200: a command answers `{ ok, code }` with `sharingRevision` when it applied, `sharing.authorize` answers `{ allowed, code }`, and the reads answer their page or `{ ok: false, code }`. A command without `idempotencyKey` is the domain answer `NOT_FOUND_OR_DENIED`. Every other answer has the body `{ "error": { "code", "message", "issues"? } }`:

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | The body is not UTF-8, not JSON, or not a JSON object; a command has a field its schema does not declare; or `expectedSharingRevision` is missing or misplaced |
| 400 | `INVALID_CURSOR` | A cursor does not open |
| 400 | `INVALID_LIMIT`, `UNKNOWN_RESOURCE_TYPE`, `UNKNOWN_ACTION`, `TOO_MANY_ASSIGNMENTS` | A listing request cannot be answered |
| 400 | `INVALID_LIMIT`, `UNKNOWN_RESOURCE_TYPE` | A history request cannot be answered |
| 401 | `UNAUTHENTICATED` | `getContext` returned `undefined` |
| 403 | `CSRF` | The origin check failed |
| 404 | `UNKNOWN_OPERATION` | The path is not a known operation, the app's sharing has no `conditionalExecution` for `sharing.executeIfUnchanged`, or no `delegatedDispatch` is configured for a delegated operation |
| 405 | `METHOD_NOT_ALLOWED` | The method is not `POST` |
| 413 | `PAYLOAD_TOO_LARGE` | The body is longer than `maxBodyBytes` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | The content type is not JSON |
| 503 | `ACCESS_LISTING_UNAVAILABLE` | `sharing.listAccessible` could not read a consistent page; the body carries a `reason` |
| 503 | `HIERARCHY_UNAVAILABLE` | The tenant's hierarchy state cannot be used, or `sharing.describeAccess` was asked about a resource with inherited access; the body carries a `reason` |
| 503 | `POLICY_UNAVAILABLE` | The active policy or the tenant's custom roles cannot be loaded; `sharing.execute` answers the same code as a 200 result |
| 503 | `AUDIT_UNAVAILABLE` | A strict decision audit could not record the decision, so none is returned |
| 500 | `INTERNAL` | Anything else thrown; it goes to `onInternalError` |

The 503 answers are expected refusals: nothing was decided, listed, or applied, and none reaches `onInternalError`. `sharing.describeInheritedAccess` and `sharing.describeAccessDetails` answer with the direct and the inherited members; both call `describeAccess` on the app's sharing, so `apiSharing` needs no extra method. `sharing.explain` answers its failures with its own fixed bodies at 400, 404, 429, and 503.

Cursors are sealed with `listingCursorKey`. Every instance that can page the same cursor must share that key, as `rolebook-add-sharing` set it up.
