# @rolebook/server

Mount the Rolebook Sharing HTTP API in your own server. `createSharingHandler` returns a web-standard
`(request: Request) => Promise<Response>` function. Tenant and actor come from `getContext`.

For clients in other languages, see the [Python, Go, and Rust HTTP examples](../../docs/HTTP_API_EXAMPLES.md).

## Mount

Generic:

```ts
import { createSharingHandler } from "@rolebook/server";

const sharingHandler = createSharingHandler({
	basePath: "/api/sharing",
	sharing,
	getContext,
});
```

Hono:

```ts
import { createSharingHonoHandler } from "@rolebook/server/hono";

app.all(
	"/api/sharing/*",
	createSharingHonoHandler({
		basePath: "/api/sharing",
		sharing,
		getContext: (c) => c.get("tenantContext"),
	}),
);
```

Next.js, in `app/api/sharing/[...rolebook]/route.ts`:

```ts
import { createSharingRouteHandlers } from "@rolebook/server/next";

export const { POST, OPTIONS } = createSharingRouteHandlers({
	basePath: "/api/sharing",
	sharing,
	getContext,
});
```

TanStack Start, in a server-only module whose `sharingHandlers` you pass as `server.handlers` of the
splat route `src/routes/api/sharing/$.ts`:

```ts
import { createSharingRouteHandlers } from "@rolebook/server/tanstack-start";

export const sharingHandlers = createSharingRouteHandlers({
	basePath: "/api/sharing",
	sharing,
	getContext,
});
```

It returns `{ ANY }`, not `{ POST, OPTIONS }`: TanStack Start renders the app for a method the route
does not handle, and with `ANY` the handler answers it with `405` and `Allow` instead.

## getContext

Derive the tenant and actor from the trusted session. Do not read them from the request body, and do
not trust headers the browser controls. Do not read the request body: the handler reads it after
`getContext` returns. Return `undefined` when there is no session; that is a 401.

To allow browsers only, require a `Sec-Fetch-Site` header here and return `undefined` when it is
missing. Requests with neither `Origin` nor `Sec-Fetch-Site` are otherwise allowed, so non-browser
SDKs keep working.

## Responses and status codes

A domain outcome is HTTP 200. Every other body is `{ "error": { "code", "message", "issues"? } }`.
`sharing.explain` has its own fixed failures; see [Inspection](#inspection-sharingexplain).

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Body is not UTF-8, not strict JSON (a duplicate object key, nesting deeper than 64), or not a JSON object; or the `command` of `sharing.execute` or `sharing.executeIfUnchanged` has a field its schema does not declare (an issue at `command.<field>`) |
| 400 | `INVALID_CURSOR` | Cursor does not open |
| 400 | `INVALID_LIMIT`, `UNKNOWN_RESOURCE_TYPE`, `UNKNOWN_ACTION`, `TOO_MANY_ASSIGNMENTS` | Listing request cannot be answered |
| 400 | `INVALID_LIMIT`, `UNKNOWN_RESOURCE_TYPE` | Audit request cannot be answered |
| 401 | `UNAUTHENTICATED` | `getContext` returned `undefined`, `null`, or a value without a non-empty `tenantId` and an `actor` with a non-empty `type` and `id` |
| 403 | `CSRF` | Origin check failed |
| 404 | `UNKNOWN_OPERATION` | Path is not a known operation |
| 405 | `METHOD_NOT_ALLOWED` | Method is not POST |
| 413 | `PAYLOAD_TOO_LARGE` | Body is longer than `maxBodyBytes` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Content-Type is not `application/json`, or has a `charset` other than `utf-8` (quoted or not, any case) |
| 500 | `INTERNAL` | Anything else thrown |
| 503 | `ACCESS_LISTING_UNAVAILABLE` (with `reason`) | `sharing.listAccessible` could not read one consistent page; see below |
| 503 | `HIERARCHY_UNAVAILABLE` (with `reason`) | The tenant's hierarchy state cannot be used |
| 503 | `POLICY_UNAVAILABLE` | The active policy or the tenant's custom roles cannot be loaded from the policy store. Fixed message `Policy unavailable`, no `reason`, not reported to `onInternalError` |
| 503 | `AUDIT_UNAVAILABLE` | A strict decision audit could not record the decision, so none is returned. Fixed message `Decision audit unavailable`, no `reason`, not reported to `onInternalError` |

`ACCESS_LISTING_UNAVAILABLE` and `HIERARCHY_UNAVAILABLE` always carry a `reason`, and no other code
has one. The hierarchy reasons are `WIRE_HIERARCHY_UNAVAILABLE_REASONS` of
`@rolebook/http`; `serialization_conflict`
means concurrent writers outlasted the storage adapter's retries, nothing was written, and the same
request can be sent again. The listing reasons are `capability_missing`, `identity_evidence_missing` or `policy_evidence_missing` (configuration or
evidence, answered at once), or `unrepresentable_identity`, `expiry_crossed`, `session_expired`,
`snapshot_unavailable` or `changed` (the last of the server's bounded attempts). A later request can
succeed once the cause is gone. The message is
fixed (`Access listing unavailable`); no page, partial page or weaker page is returned. The Error
schema enforces the pairing: a reason on any other code, an unknown reason, or either of these codes
without its reason is malformed. Only a 503 on `sharing.listAccessible` is a listing refusal; the same valid envelope
with another status or operation is reported as an ordinary HTTP error with that code. Clients built
before this code existed reject the body and report a 503
`UNEXPECTED_RESPONSE` until they are upgraded. There is no HTTP `listAccess` operation.
A strict-listing refusal is an expected outcome, not a fault: it is not reported to
`onInternalError`. Anything else thrown is still a reported 500 `INTERNAL`.

The `error.message` of `InvalidCursorError`, `AccessibleListingError`, and `AuditHistoryError` is
forwarded verbatim. Those messages, including the messages of adapter subclasses, must stay free of
tenant data.

## Inspection: `sharing.explain`

`POST {basePath}/v1/sharing.explain` serves `TenantSharing.explain`, a privileged current-state
inspection. It is enabled only when the `sharing` root's `inspectionEnabled` is exactly `true` when
the handler is created (a root created with an `inspection` configuration). The flag is read once;
absent, `false`, or anything else is disabled, and nothing the root does later enables it.

The request passes the ordinary checks first, unchanged: method (405), CORS preflight, CSRF (403),
content type (415), and `getContext` (401). Then:

- Disabled answers the private 404 below without reading the body, and calls no limiter, audit
  sink, or `explain`.
- Enabled reads at most 8 KiB (or `maxBodyBytes`, when that is smaller). A longer body is the
  ordinary 413 `PAYLOAD_TOO_LARGE`, decided while reading and before parsing. A body that is not
  UTF-8 or not JSON is the ordinary 400.
- The body is exactly the library input: a JSON object whose keys are only `resource`, `action`,
  `subject`, and `field`. Any other key, such as `tenantId`, `actor`, or `context`, and any body that
  is not an object, is the fixed 400 and is never forwarded. Tenant and actor come only from
  `getContext`.

| Status | Body | When |
| --- | --- | --- |
| 200 | `{ "ok": true, "code": "EXPLAINED", "explanation": { ... } }` | The library's result, checked against the `ExplainResult` schema before it is sent |
| 400 | `{ "error": { "code": "INVALID_REQUEST", "message": "Invalid request" } }` | Not exactly the explain input |
| 404 | `{ "error": { "code": "NOT_FOUND_OR_DENIED", "message": "Not found or denied" } }` | Disabled, a missing or hidden resource, a denied inspector, or an unavailable target |
| 429 | `{ "error": { "code": "RATE_LIMITED", "message": "Rate limited" } }` | The limiter refused |
| 503 | `{ "error": { "code": "INSPECTION_UNAVAILABLE", "message": "Inspection unavailable" } }` | Any operational failure |

The three kinds of 404 are byte-identical, headers included. Every response of this operation has
`Cache-Control: no-store` and a JSON content type. A thrown or rejected `explain`, a body stream that
fails, or a result that is not exactly one documented shape is the fixed 503. Nothing on this path
is passed to `onInternalError`, logged, or echoed: no body, query, or exception text. A `getContext`
that throws is still the ordinary 500, but it is not reported for this operation either.

## CSRF and CORS

A request with an `Origin` is allowed when that origin is the request's own origin or is listed in
`allowedOrigins` or `cors.origins`. `Origin: null` is refused. A request with no `Origin` and a
`Sec-Fetch-Site` header is allowed only for `same-origin`. A request with neither header is allowed.

Behind a proxy that rewrites the host, list the public origin in `allowedOrigins`. CORS headers are
added only when `cors` is set and the request's `Origin` is one of `cors.origins`.

## Idempotency

Clients choose keys. Use one key per user intent and send the same key again when retrying that
intent. The server never generates or rewrites a key. A replay answers `ALREADY_APPLIED` and does
not include an invitation token.

## Running more than one instance

Listing and audit cursors are sealed with `listingCursorKey`. Configure one shared key from
`generateListingCursorKey()` wherever more than one process, instance, or restart may page the same
cursor. From `packages/sharing/src/sharing.ts`:

> Secret key that seals `listAccessible()` and `auditHistory()` cursors (AES-256-GCM, each kind
> under its own derived key): `generateListingCursorKey()` output, used as its UTF-8 bytes, or
> at least 32 random bytes as a `Uint8Array`. Pass an ordered list to rotate: the first key
> seals and every key opens. When omitted, each `createSharing` instance generates its own
> random key, so a cursor is valid only within the instance that issued it; configure one
> shared key for paging across processes, instances, or restarts.

## Response core: `@rolebook/server/core`

For a host that owns its own HTTP admission, `@rolebook/server/core` exposes the handler's response
core. The host authenticates the request, derives the `TenantContext` from its own session,
recognizes the operation, and applies its own routing, CORS, CSRF, and media-type checks (the entry
also exports `csrfAllowed`, `isJsonContentType`, `createResponseHeaders`, and `errorResponse` for
that). `createSharingCore({ sharing, maxBodyBytes, onInternalError })` validates those options as the
handler does, and `run({ operation, request, context, headers })` answers the admitted operation
exactly as `createSharingHandler` does after its checks: body limits and decoding, the operation,
the error mapping above, and serialization. `run` never rejects and adds only the JSON
`content-type` to the `headers` it is given. The core never reads a session, a header-supplied
tenant, or CORS configuration; `createSharingHandler` itself is built on it.

## Access-change webhooks: `@rolebook/server/webhooks`

`createWebhookDelivery({ store, endpoints })` drains committed access changes from a storage
adapter's `AccessChangeDeliveryStore` and POSTs each one, signed with HMAC-SHA-256, to the endpoint
configured for its tenant. Delivery is at least once and ordered per resource by commit;
`webhookDeliveryFromEnv` reads the same configuration from `ROLEBOOK_WEBHOOK_*` variables and returns
`undefined` when none is set. See the [access-change webhooks](https://rolebook.dev/docs/sharing/webhooks)
page for the payload, signature, retry and ordering rules.

## Limits

`maxBodyBytes` defaults to 65536 and must be an integer from 1 to 1048576. A larger `Content-Length`
is refused before the body is read. A stream is cancelled as soon as the running total passes the
limit. `sharing.explain` uses 8192 bytes, or `maxBodyBytes` when that is smaller.
