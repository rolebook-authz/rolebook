# @rolebook/http

Wire contract for the Rolebook Sharing HTTP API. It defines the operation names, the JSON shapes,
the request decoder, the response serialisers, the client encode and revive helpers, and the
OpenAPI 3.1 document.

Every operation is `POST {basePath}/v1/{operation}` with a JSON object body. Tenant and actor are
not part of the body. Dates are RFC 3339 strings from `Date.prototype.toISOString()`.

See [Python, Go, and Rust examples](../../docs/HTTP_API_EXAMPLES.md) for authentication, permission checks,
grants, invitation issuance and acceptance, and idempotent retries using the official SDKs.
The guide also includes raw JSON requests for direct HTTP integrations.

## Operations

| Operation | Body keys copied | Result |
| --- | --- | --- |
| `sharing.authorize` | `resource`, `action` | `{ allowed, code }` |
| `sharing.permissions` | `resource` | permissions, or `{ ok: false, code }` |
| `sharing.describeAccess` | `resource` | access description, or `{ ok: false, code }` |
| `sharing.listAccessible` | `type`, `action`, `limit`, `cursor` | `{ resources, nextCursor?, exhausted }` |
| `sharing.auditHistory` | `resource`, `limit`, `cursor` | audit page, or `{ ok: false, code }` |
| `sharing.execute` | `command` | mutation result |
| `sharing.explain` | `resource`, `action`, `subject`, `field` | `{ ok: true, code: "EXPLAINED", explanation }` |
| `sharing.executeIfUnchanged` | `command`, `expectedSharingRevision` | mutation result |
| `sharing.describeInheritedAccess` | `resource` | direct and inherited access, or `{ ok: false, code }` |
| `sharing.describeAccessDetails` | `resource` | direct and inherited access with `roleUnavailable`, or `{ ok: false, code }` |
| `sharing.delegated.check` | `dispatch`, `permission`, `resource`, `field` | `{ code: "ALLOWED", witness? }` or `{ code: "REFUSED" \| "UNAVAILABLE" }` |
| `sharing.delegated.issueRoot` | `delegate`, `audience`, `bounds`, `maxOnwardHops`, `idempotencyKey` | `GrantWriteResult` |
| `sharing.delegated.issueChild` | `parentGrantId`, `delegate`, `bounds`, `idempotencyKey` | `GrantWriteResult` |
| `sharing.delegated.narrow` | `grantId`, `expectedRevision`, `bounds`, `maxOnwardHops` | `GrantWriteResult` |
| `sharing.delegated.revoke` | `grantId` | `GrantWriteResult` |
| `sharing.delegated.listGrants` | `role`, `includeRevoked`, `includeExpired`, `limit`, `cursor` | `GrantListResult` |
| `sharing.delegated.resolveOutcome` | `attemptHandle`, `intent` | `AttemptResult` |

That is all 17 operations (`SHARING_OPERATIONS`). The direct operations drop keys not in their list,
except `sharing.explain`, which refuses any other key (see
[Inspection](#inspection-sharingexplain)). The seven `sharing.delegated.*` operations validate the
whole body against their closed request schema first: an undeclared key at any depth (for example
`tenantId`, `actor`, `onBehalfOf` or `receivingAudience`) is `400 INVALID_REQUEST`. A server
answers them only when it is given a delegated dispatch, and `404 UNKNOWN_OPERATION` otherwise. They
check delegated authority, manage grants and recover a sealed attempt; none executes a protected or
managed resource write. `sharing.execute` and
`sharing.executeIfUnchanged` revive RFC 3339 `expiresAt` and `membershipExpiresAt` values back into
`Date`s. Other command values are forwarded unchanged.

`sharing.executeIfUnchanged` applies its command only while the resource's sharing revision is
still `expectedSharingRevision`, checked in the same commit as the write, and answers
`SHARING_REVISION_CHANGED` otherwise; the command's own committed retry still answers
`ALREADY_APPLIED`. It is a separate operation so that a server without it answers 404
`UNKNOWN_OPERATION` rather than ignoring the precondition. A newer `@rolebook/server` (and the
Better Auth plugin) answers the same 404 when its sharing runtime does not declare
`conditionalExecution`, after authentication and the body checks, without calling the runtime.
`sharing.execute` refuses a command that carries `expectedSharingRevision` with 400.

The mutation result's failure codes are `WIRE_MUTATION_FAILURE_CODES`, checked against
`@rolebook/sharing`'s `SharingMutationResult` at compile time. `bun run spec` writes `openapi.json`
and the Python, Go and Rust SDK schema snapshots; `bun run spec:check` checks all four.

`parseRfc3339` accepts only real calendar values: an impossible date such as `2025-02-30` or
`T24:00:00`, a leap second, or an offset outside `-23:59..+23:59` stays a string, and Sharing
answers it as an invalid expiry instead of rolling it over to a later instant.

## Checking responses

`matchesSchema(name, value)` checks parsed JSON against one of the contract's schemas, with the
same rules as the Python, Go and Rust SDKs: required fields, exact types, ranges, no undeclared
fields, well-formed strings and real RFC 3339 dates. `isValidResult(operation, value)` checks an
HTTP 200 result for its operation (`RESULT_SCHEMA_NAMES`; `REQUEST_SCHEMA_NAMES` names the request
schemas). `parseStrictJson(text)` parses a body and refuses duplicate object keys and nesting
deeper than 64 levels. `@rolebook/client` uses all three on every response.

## Errors

A domain outcome is HTTP 200. Every other response body is
`{ "error": { "code", "message", "issues"? } }`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Body is not UTF-8, not strict JSON (a duplicate object key, nesting deeper than 64), or not a JSON object |
| 400 | `INVALID_CURSOR` | Cursor does not open |
| 400 | `INVALID_LIMIT`, `UNKNOWN_RESOURCE_TYPE`, `UNKNOWN_ACTION`, `TOO_MANY_ASSIGNMENTS` | Listing request cannot be answered |
| 400 | `INVALID_LIMIT`, `UNKNOWN_RESOURCE_TYPE` | Audit request cannot be answered |
| 401 | `UNAUTHENTICATED` | No complete tenant context (`tenantId` and `actor`) |
| 403 | `CSRF` | Origin check failed |
| 404 | `UNKNOWN_OPERATION` | Path is not a known operation, or `sharing.executeIfUnchanged` on a runtime without `conditionalExecution` |
| 405 | `METHOD_NOT_ALLOWED` | Method is not POST |
| 413 | `PAYLOAD_TOO_LARGE` | Body is longer than the limit |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Content-Type is not JSON |
| 500 | `INTERNAL` | Anything else |
| 503 | `ACCESS_LISTING_UNAVAILABLE` (with `reason`) | `sharing.listAccessible` could not read one consistent page; see below |
| 503 | `HIERARCHY_UNAVAILABLE` (with `reason`) | The tenant's hierarchy state cannot be used, so nothing was decided, listed or applied; see below |
| 503 | `POLICY_UNAVAILABLE` | The active policy or the tenant's custom roles cannot be loaded; fixed message, no `reason` |
| 503 | `AUDIT_UNAVAILABLE` | A strict decision audit could not record the decision, so none is returned; fixed message, no `reason` |

`ACCESS_LISTING_UNAVAILABLE` and `HIERARCHY_UNAVAILABLE` always carry a `reason`, and no other code
has one. The hierarchy reasons are `WIRE_HIERARCHY_UNAVAILABLE_REASONS`; `serialization_conflict`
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

The schemas in `openapi.json` describe valid input. The server does not enforce them. It forwards
field values to Rolebook Sharing, which answers most malformed values with a 200 domain code. One
rule is enforced: a command (the `command` of `sharing.execute` and `sharing.executeIfUnchanged`)
may carry only the fields its schema declares. Any other field answers `400 INVALID_REQUEST`, so a
misspelled restriction such as `expires_at` is never dropped and the broader command applied.

## Access-change webhooks: `@rolebook/http/webhooks`

The webhook request body (`WireAccessChangeWebhook`, whose `event` is a `WireAuditEvent`), its
HMAC-SHA-256 signature, and `verifyAccessChangeWebhook`, which a receiver calls with its secret, the
request headers and the raw body, preferably as bytes. It reads the body once, checks the
signature in constant time, and rejects stale timestamps. See the [access-change webhooks](https://rolebook.dev/docs/sharing/webhooks) page.

## Inspection: `sharing.explain`

`sharing.explain` carries `TenantSharing.explain`, a privileged current-state inspection that is
disabled unless the server's sharing instance has an `inspection` configuration. Its body is exactly
the library input (`ExplainRequest`), and its HTTP 200 is exactly the library's success,
`{ ok: true, code: "EXPLAINED", explanation }` (`ExplainResult`, with `InspectionEnvelope` and the
decision, trace, and condition schemas under it). `serializeResult("sharing.explain", result)`
copies a result exactly as plain JSON data and throws a `TypeError` for anything else; the server
sends the copy only when it matches `ExplainResult`.

The operation's failures have fixed bodies, each its own schema:

| Status | Schema | Body |
| --- | --- | --- |
| 400 | `ExplainInvalidRequest` | `{ "error": { "code": "INVALID_REQUEST", "message": "Invalid request" } }` |
| 404 | `ExplainNotFoundOrDenied` | `{ "error": { "code": "NOT_FOUND_OR_DENIED", "message": "Not found or denied" } }` |
| 429 | `ExplainRateLimited` | `{ "error": { "code": "RATE_LIMITED", "message": "Rate limited" } }` |
| 503 | `ExplainUnavailable` | `{ "error": { "code": "INSPECTION_UNAVAILABLE", "message": "Inspection unavailable" } }` |

The 404 covers a disabled feature, a missing or hidden resource, a denied inspector, and an
unavailable target alike. 401, 403, 405, 413 (over 8 KiB), 415, 500, and a 400 for a body that is
not UTF-8 or JSON are the ordinary errors above. `HttpInspectionResult` is the client-side union:
the success, or `{ ok: false, code }` for one of the four fixed failures. The library's
`INSPECTION_DISABLED` and `TARGET_UNAVAILABLE` never cross the wire.

Regenerate the document with:

```sh
bun run --cwd packages/http spec
```
