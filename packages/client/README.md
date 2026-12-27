# @rolebook/client

A typed `fetch` client for the Rolebook Sharing HTTP API.

## Create a client

```ts
import { createIdempotencyKey, createSharingClient } from "@rolebook/client";

const sharing = createSharingClient({
	baseUrl: "/api/sharing",
	credentials: "include",
	headers: { "x-session": session },
});
```

`createSharingClient()` without a type argument stays supported. Pass the resource catalog when
the calls should be checked against your resources.

## Typed resources

Keep the resource names, roles, and actions in one catalog. The compiled example is
[`typecheck/`](./typecheck). The server definition spreads each entry and supplies the adapter.
The browser client imports only the catalog type, not the server module.

```ts
const catalog = {
	document: {
		memberRoles: { editor: "document_editor", viewer: "document_viewer" },
		ownershipRole: "document_owner",
		actions: { read: "document:read", comment: "document:comment" },
		management: {
			members: "document:share",
			invitations: "document:share",
			ownership: "document:share",
		},
	},
	folder: {
		memberRoles: { manager: "folder_manager" },
		ownershipRole: "folder_owner",
		actions: { list: "folder:list" },
		management: {
			members: "folder:share",
			invitations: "folder:share",
			ownership: "folder:share",
		},
	},
} as const;

const resources = createSharingClient<AppResources>({ baseUrl: "/api/sharing" });
await resources.authorize({ resource: { type: "document", id: "document-1" }, action: "read" });
await resources.listAccessible({ type: "folder", action: "list", limit: 20 });
```

`AppResources` is the catalog plus the generic adapter seam. `@rolebook/sharing` is a required
peer because the declarations import it. The client imports it only as types, so it adds nothing
to the browser bundle.

`baseUrl` is a path or an absolute URL. One trailing slash is removed. `fetch` defaults to the
platform `fetch`. `credentials` defaults to `"same-origin"`.

## Timeouts

`timeoutMs` bounds each call, from sending the request to reading the whole response. It defaults
to `DEFAULT_TIMEOUT_MS` (10000, the default of the Python, Go and Rust SDKs) and must be an
integer from 1 to 2147483647. The client passes an `AbortSignal` to `fetch`; a custom `fetch` that
ignores it is still cut off on time, and the client cancels its response body. A call that runs out
of time rejects with `SharingHttpError`, `code: "TIMEOUT"` and `status: 0`, never with a result. A
timed-out mutation may still have been applied on the server: retry it with the same idempotency key.

```ts
const sharing = createSharingClient({ baseUrl: "/api/sharing", timeoutMs: 5_000 });
```

## Results differ from in-process

`authorize` returns `{ allowed, code }` and has no `decision`. `permissions` entries in `decisions`
are `{ allowed }` only. `listAccessible` resources are `{ resource }` and have no `snapshot`.
`describeAccess` and `auditHistory` revive their timestamps to `Date`.

## Errors

Cursor, listing and audit failures throw `InvalidCursorError`, `AccessibleListingError` and
`AuditHistoryError`. A `listAccessible` page the server could not read consistently (HTTP 503
`ACCESS_LISTING_UNAVAILABLE`) throws `AccessListingUnavailableError` with the server's `reason`
(`capability_missing`, `identity_evidence_missing` and `policy_evidence_missing` are configuration
or evidence problems; the others were the last of the server's bounded attempts). A body pairing
that code and a reason incorrectly throws `SharingHttpError` `UNEXPECTED_RESPONSE`; the valid
envelope with another status or operation throws `SharingHttpError` with that code. Every other HTTP error throws `SharingHttpError`, including a 503 `POLICY_UNAVAILABLE` (the server's policy store could not be read; nothing was decided). These are the client's own
classes. They are not `instanceof` the classes from `@rolebook/sharing`. Check `name` or `code`.

Every response is checked against the wire contract (`@rolebook/http/openapi.json`) before it is
returned, with the same rules as the Python, Go and Rust SDKs: strict JSON with no duplicate keys,
the operation's result schema, no undeclared fields, and real RFC 3339 dates. An HTTP 200 body that
fails, such as an HTML sign-in page from a proxy or `{"allowed":"false"}`, throws
`SharingHttpError` with `code: "UNEXPECTED_RESPONSE"` and `status: 200`; so does an error body
that does not match the contract's `Error` schema, with its own status. A rejected `fetch`
(network failure) is passed through unchanged. None of these is ever returned as a decision.

The client does not follow redirects, as the Python, Go and Rust SDKs do not. A redirect to another
origin would re-send the request's credentials and a body that can hold an invitation token. The
request is sent with `redirect: "error"`, so the platform `fetch` rejects it, and a custom `fetch`
that returns a `3xx` response or one it already followed throws `SharingHttpError` with
`code: "UNEXPECTED_RESPONSE"`.

`maxResponseBytes` caps how much of a response body the client reads. It defaults to
`DEFAULT_MAX_RESPONSE_BYTES` (4194304, the default of the Python, Go and Rust SDKs) and must be an
integer from 1 to 67108864. A larger body throws `SharingHttpError` with
`code: "UNEXPECTED_RESPONSE"`.

## Inspection

`explain({ resource, action, subject?, field? })` calls `sharing.explain`, the privileged
current-state inspection, when the server enables it. `subject` defaults to the authenticated
actor. It resolves to an `HttpInspectionResult` (re-exported from `@rolebook/http`):

```ts
const result = await sharing.explain({
	resource: { type: "document", id: "document-1" },
	action: "read",
	subject: { type: "user", id: "user-2" },
});
if (result.ok) result.explanation.decision; // EXPLAINED
else result.code; // INVALID_REQUEST | NOT_FOUND_OR_DENIED | RATE_LIMITED | INSPECTION_UNAVAILABLE
```

The client checks the status and the exact body. Only a 200 that matches the `ExplainResult`
schema, or exactly the fixed body of a 400, 404, 429, or 503, becomes a result. Everything else,
such as a 404 with any other body or a 200 of the wrong shape, takes the usual error path above.
A 401, a 413 for a body over 8 KiB, a timeout, and a network failure keep their usual errors. A
disabled server, a hidden resource, a denied inspector, and an unavailable target are all
`NOT_FOUND_OR_DENIED`; the client never tells them apart. An inspection result is never a
permission. Do not retry `INSPECTION_UNAVAILABLE` automatically.

## Idempotency

Call `createIdempotencyKey()` once per user intent and send that key on the command. Send the same
key again when retrying that intent. A replay answers `ALREADY_APPLIED` and does not include an
invitation token.
