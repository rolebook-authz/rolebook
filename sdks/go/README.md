# Rolebook Go SDK

For versioned GitHub releases and private installation, see [SDK distribution](../RELEASING.md).

A standard-library client for the Rolebook Sharing HTTP API. Authorization stays on the server.
This checkout contains the SDK; it is not yet a published module release. Go 1.23 or later is
required (`go 1.23.0` in `go.mod`). Tested in CI on Go 1.27.3; the declared floor 1.23 is not
exercised in CI.

The package name is `rolebook`, and its module path is
`github.com/rolebook-authz/rolebook/sdks/go`.

To use this checkout from another Go module, add a local replacement:

```go
require github.com/rolebook-authz/rolebook/sdks/go v0.0.0
replace github.com/rolebook-authz/rolebook/sdks/go => /absolute/path/to/rolebook/sdks/go
```

```go
import (
    "context"
    "net/http"
    rolebook "github.com/rolebook-authz/rolebook/sdks/go"
)

client, err := rolebook.NewClient(rolebook.Options{
    BaseURL: "https://api.example.com/api/sharing",
    Headers: http.Header{"Authorization": {"Bearer " + credential}},
})
if err != nil { /* handle configuration error */ }
decision, err := client.Authorize(context.Background(), rolebook.Ref{
    Type: "project", ID: "project_1",
}, "read")
if err != nil || !decision.Allowed { /* refuse the protected operation */ }
```

Your host must verify the credential and establish the actor and tenant in `getContext`. No actor
or tenant is sent in the request body. The SDK clones `Headers` once per operation and merges
`HeaderProvider` output over that copy before retries. Omitted headers keep their static values, even for empty
output. Avoid combining static credentials with a per-user provider. Return an error if an
expected credential is unavailable. Use the final HTTPS endpoint without a query or fragment; redirects are refused.

## API

- `Authorize(ctx, resource, action)` returns a `Decision`.
- `Permissions(ctx, resource)` returns a `PermissionsResult`.
- `DescribeAccess(ctx, resource)` returns an `AccessResult`.
- `ListAccessible(ctx, ListRequest)` returns an `AccessiblePage`.
- `AuditHistory(ctx, AuditRequest)` returns an `AuditResult`.
- `ExecuteIfUnchanged(ctx, command, expectedSharingRevision)` sends the observed sharing revision as an opaque string of 1–128 UTF-16 code units, matching the HTTP schema and `@rolebook/client`. A stale revision returns `SHARING_REVISION_CHANGED`; replaying a committed key returns `ALREADY_APPLIED`. A server without conditional execution returns HTTP 404 `UNKNOWN_OPERATION`.
- `Execute(ctx, Command)` returns a `MutationResult`. Typed helpers are `GrantRole`, `ChangeRole`,
  `RevokeMember`, `TransferOwnership`, `IssueInvitation`, `AcceptInvitation`, and `RevokeInvitation`.
- Pass `LeaveInput{MutationInput: input}` to `Execute` or `ExecuteIfUnchanged` to remove the
  caller's own direct membership when the server enables `allowLeave`.
- `Explain(ctx, ExplainRequest)` returns an `ExplainResult` (see [Inspection](#inspection)).

HTTP 200 denials are returned as domain results. Check `Allowed` or `OK` before using their payload.
HTTP failures return `*HTTPError` (status, code, message, issues); network failures return
`*TransportError` (unwraps the cause); malformed success payloads return `*ProtocolError`.
Use `errors.As` to distinguish these. Requests are checked locally against the same contract as
the Python and Rust SDKs before credentials are resolved or anything is sent: a string that is not
valid UTF-8 (which `encoding/json` would otherwise silently rewrite to U+FFFD), an empty or
over-long identifier (lengths count UTF-16 code units, as the server does), a missing recipient
field or a limit outside 1..100 returns an error matching `errors.Is(err, ErrInvalidRequest)`.
Wire dates must be RFC 3339 with an upper-case `T`, `Z` or a `+hh:mm`/`-hh:mm` offset, and no
fraction or one to three fractional digits, matching the server decoder and the other SDKs.
Error strings omit response bodies and HTTP error messages;
inspect details only in an appropriate diagnostics channel. Responses are checked against the
committed HTTP schema. Times in read results are parsed as `time.Time`.
Malformed HTTP error envelopes, including duplicate keys or unknown error codes, preserve the HTTP
status but report `UNEXPECTED_RESPONSE` without retaining unvalidated messages or issues.

Each mutation input embeds `MutationInput{Resource: resource, IdempotencyKey: savedKey}`. Generate
and durably save that key once per user intent. The SDK never invents or changes it. `MaxAttempts`
defaults to 1; set 2..5 to opt in to bounded exponential retries with jitter on transport errors and
HTTP 500/502/503/504. Exact serialized input and headers are reused. The transport cannot
replay POSTs inside an attempt, even with an idempotency header. Domain refusals, including
`CONFLICT`, are returned without an automatic retry. A context cancellation ends retries.
`Timeout` defaults to ten seconds per attempt, with an overall deadline controlled by the context.
`MaxResponseBytes` defaults to 4 MiB and can be set to at most 64 MiB; exceeding it fails rather
than accepting a partial response. An HTTP 200 body whose arrays and objects nest deeper than 64
levels, the limit of `@rolebook/http`'s `parseStrictJson`, returns `*ProtocolError`; a deeper
non-200 body returns `*HTTPError` with code `UNEXPECTED_RESPONSE`.

Two HTTP 503 errors carry an allowlisted `reason`, and the schema requires it on exactly those two
codes. `ListAccessible` returns `*AccessListingUnavailableError` (status, reason, message) for HTTP
503 `ACCESS_LISTING_UNAVAILABLE`. Every operation returns `*HierarchyUnavailableError` (status,
reason, message) for HTTP 503 `HIERARCHY_UNAVAILABLE`: the tenant's hierarchy state cannot be used,
and nothing was decided, listed or applied. A missing or unknown reason, a reason on any other code,
and `HIERARCHY_UNAVAILABLE` with a status other than 503 return `*HTTPError` with code
`UNEXPECTED_RESPONSE`. A 503 is retried within the configured attempts like any other. A
`MutationResult` with `OK == false` and `Code` `HIERARCHY_UNAVAILABLE`, `DELEGATION_UNAVAILABLE` or
`INHERITED_SCOPE_UNSUPPORTED` is an HTTP 200 domain refusal returned as an ordinary result, not this
error.
The supplied `HTTPClient` is copied; its transport is reused without altering caller configuration.
If it has a cookie jar, cookies for the endpoint are captured once per operation together with
explicit headers. Response cookies update the jar for later operations but cannot change a retry's
authentication, even when an intervening response contains `Set-Cookie`.

Request dates use UTC RFC 3339 strings with millisecond precision. For `ChangeRoleInput.ExpiresAt`,
`nil` preserves the current expiry, `ClearExpiry()` sends JSON null, and `SetExpiry(time)` replaces
it. For invitations, `MembershipExpiresAt` must be later than `ExpiresAt` if supplied.
`SubjectRecipient(ref)` and `EmailRecipient(email)` construct recipient variants.

## Inspection

`Explain` calls `sharing.explain`, the privileged current-state inspection, when the server enables
it. `Subject` defaults to the authenticated actor when `nil`; `Field` is omitted when `nil` (a
non-nil pointer to `""` is serialized as supplied and rejected by the server).

```go
subject := rolebook.Ref{Type: "user", ID: "alice"}
result, err := client.Explain(ctx, rolebook.ExplainRequest{
    Resource: rolebook.Ref{Type: "project", ID: "project_1"},
    Action:   "read",
    Subject:  &subject,
})
if err != nil { /* handle transport, HTTP, or protocol error */ }
if result.OK {
    decision := result.Explanation.Decision
    _ = decision
} else {
    // INVALID_REQUEST, NOT_FOUND_OR_DENIED, RATE_LIMITED, or INSPECTION_UNAVAILABLE
    _ = result.Code
}
```

It mirrors `@rolebook/client` and the Python and Rust SDKs, and is tested against the same wire
fixtures. Only an HTTP 200 matching the `ExplainResult` schema, or exactly the fixed body of a 400,
404, 429, or 503, becomes an `ExplainResult`; on failure `OK` is `false` and `Code` is the fixed
code. Every other response returns an error: `*ProtocolError` for a 200 of the wrong shape,
`*HTTPError` for anything else, including a 404 with another body, a 401, and a 413 for a body over
8 KiB. A disabled server, a hidden resource, a denied inspector, and an unavailable target are all
`NOT_FOUND_OR_DENIED`. `Explain` is never retried, whatever `MaxAttempts` is: do not retry
`INSPECTION_UNAVAILABLE` automatically either. An inspection result is never a permission.

## Server compatibility

The SDK checks every response against a closed snapshot of the HTTP contract
(`response-schema.json`): unknown fields, unknown result codes and changed types are rejected
rather than guessed at, so an unrecognized response can never be read as an allow. The Python and
Rust SDKs follow the same policy. As a consequence, if the server starts returning a field or code
that this SDK version does not know, every affected call returns `*ProtocolError`, even though the
server handled the request.

For mutations, **`*ProtocolError` (like `*TransportError`) does not mean the mutation failed**: it
may already have committed. Do not treat it as a refusal and do not create a new intent with a new
key. To find the outcome, resend the same saved input with the same `IdempotencyKey`, under the
same actor and tenant, within the server's replay-retention window: a committed mutation replays
as `ALREADY_APPLIED` and is not applied twice. If the replay also fails with `*ProtocolError`,
upgrade the SDK first, or check the state with `DescribeAccess` or `AuditHistory`. A lost
invitation token cannot be recovered this way (see below).

Use the SDK release built from the same Rolebook version as the server, and upgrade the SDK and
the server together. Deploy SDK upgrades to every client before, or at the same time as, a server
release that changes the response contract.

An invitation token is returned only on a newly `APPLIED` issuance. `ALREADY_APPLIED` has no token.
Store/deliver the initial token securely; retrying cannot recover a lost token. An acceptance must
run under the recipient's authenticated context, with its own saved idempotency key.

## Example and checks

From the repository root:

```sh
go -C examples/http/go run . check
```

See [the HTTP guide](../../docs/HTTP_API_EXAMPLES.md) for environment setup and all example commands.
From this directory:

```sh
gofmt -l .
go vet ./...
go test ./...
go build ./...
```

The integration tests run when `ROLEBOOK_TEST_URL` points at the repository fixture server;
`sdks/tests/run.py --language go` starts that fixture and runs the SDK against the real handler.
`response-schema.json` mirrors `packages/http/openapi.json`'s `components.schemas`; update both
when the wire contract changes. Unit tests check the snapshot against the server source when it
is available in the checkout. There are no third-party runtime or test dependencies.

## Decision service

`DecisionClient` calls the Rolebook decision service (`rolebook/decision-service/v1`), a general
Core check service separate from the Sharing HTTP API. Rolebook Core on the server is the only
evaluator; this client only sends checks and classifies answers. The wire contract is described
in [`packages/decision-service/README.md`](../../packages/decision-service/README.md).

```go
client, err := rolebook.NewDecisionClient(rolebook.DecisionOptions{
    BaseURL: "https://decisions.example.com",
    Token:   credential, // or TokenProvider: func(ctx context.Context) (string, error)
})
if err != nil { /* handle configuration error */ }
outcome, err := client.Check(ctx, "acme", rolebook.CheckRequest{
    Subject:  rolebook.Ref{Type: "user", ID: "alice"},
    Resource: rolebook.Ref{Type: "project", ID: "p1"},
    Action:   "read",
})
if err != nil { /* invalid local input; nothing was sent */ }
if err := rolebook.Enforce(outcome); err != nil { /* refuse */ }
```

- `Check(ctx, scopeID, CheckRequest)` sends `POST {base}/v1/scopes/{scopeID}/decisions:check`;
  `CheckBatch(ctx, scopeID, []BatchCheck)` sends 1..100 uniquely identified checks to
  `decisions:checkBatch`. Requests carry `Authorization: Bearer <token>` and the media type
  `application/vnd.rolebook.decision-service.v1+json` as `Content-Type` and `Accept`. `Field` is
  omitted when empty.
- The returned `error` is non-nil only for invalid local input (`errors.Is(err,
  ErrInvalidRequest)`): a scope id outside `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`, a batch outside
  1..100 items, a duplicate or malformed item id, or a ref, action or field outside Core's
  grammar. Nothing is sent.
- Every other result is a typed `Outcome`: `Allowed`, `Denied` (`EXPLICIT_DENY` or
  `NOT_GRANTED`), `NoDecision` (the service's error code, HTTP status and request id) or
  `Unavailable` (the client could not prove a decision; `Cause` holds a `*TransportError`,
  `*ProtocolError` or the token provider's error). A network failure, timeout, redirect,
  oversize body, token provider failure or any response that violates the contract (unknown
  media type, members, codes or kinds, a status that disagrees with its error, an `allowed` that
  contradicts its code, a mismatched `X-Request-Id`, a cacheable response, duplicate JSON keys,
  unsafe integers) is `Unavailable`, never a deny and never an allow.
- A batch is either a whole-envelope `NoDecision` or `Unavailable` in `BatchOutcome.Whole`, or
  `Results` holding exactly the requested ids in input order. Any other set or order of ids, or an
  item error outside the item-error set, makes the whole batch `Unavailable`.
- `Enforce(outcome)` is fail-closed: it returns nil only for `Allowed`. `BatchOutcome.EnforceItem(id)`
  and `EnforceAll()` do the same per item and for the whole batch; an unknown id and the zero
  value are refused. Refusals match `errors.Is(err, ErrDecisionRefused)`.
- Each call makes one attempt with no retry. `Timeout` defaults to 2 seconds.
  `TokenProvider` must honor context cancellation for this deadline to bound credential resolution.
  A late result returns `Unavailable` without sending a request. `MaxResponseBytes` defaults
  to 1 MiB. The SDK copies the supplied `HTTPClient`, disables redirects and ignores its cookie jar.
  Set exactly one of `Token` and `TokenProvider`. Options and client print as fixed strings,
  keeping credentials out of logs.

**A remote `Allowed` is an observation at the decision point. It never fences a later SQL
write.** A protected write needs its own transactional check inside the transaction that performs
it.

The client replays the shared conformance corpus
[`../conformance/decision-service-v1.json`](../conformance/README.md) against a loopback stub in
`decisions_test.go`.

## Delegated authority

The Sharing client exposes `DelegatedCheck`, `DelegatedIssueRoot`, `DelegatedIssueChild`, `DelegatedNarrow`, `DelegatedRevoke`, `DelegatedListGrants`, `DelegatedResolveOutcome`. Narrowing uses one transport attempt because the server may have committed the revision change before a response was lost. Supply the grant selector for a check and keep the original intent and sealed handle for outcome recovery. An older or unconfigured server returns HTTP 404 with `UNKNOWN_OPERATION`. [Sharing HTTP contract](https://rolebook.dev/docs/http-api)
