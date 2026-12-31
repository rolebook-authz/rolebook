# Rolebook Python SDK

For versioned GitHub releases and private installation, see [SDK distribution](../RELEASING.md).

A synchronous, typed client for the Rolebook Sharing HTTP API: nine of its ten direct operations
(every one but `sharing.describeInheritedAccess`, whose inherited rows `describe_access_details`
returns) and its seven `sharing.delegated.*` operations. Runtime uses
only Python's standard library. Python 3.9 or later is required. Tested in CI on Python 3.13.9;
the declared floor 3.9 is not exercised in CI (lint and type checks target 3.9 syntax). This
checkout is not a claim that the package has been published to PyPI.

From the repository root:

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install ./sdks/python
```

```python
from rolebook import SharingClient

sharing = SharingClient(
    "https://app.example.com/api/sharing",
    headers={"Authorization": "Bearer your-application-credential"},
    timeout=10,
)
resource = {"type": "project", "id": "project_1"}
decision = sharing.authorize(resource, "read")
if decision["allowed"]:
    pass  # Perform the protected operation in your application's consistency model.

result = sharing.grant_role(
    resource, {"type": "user", "id": "alice"}, "viewer",
    idempotency_key="saved-intent-001",
)
if not result["ok"]:
    print(result["code"])
```

The host application's `getContext` verifies credentials and resolves the tenant and actor. The
SDK does not issue credentials or send tenant/actor assertions. `headers` also accepts a callable
returning a mapping; it runs once per logical operation, and headers stay fixed across retries.
Use HTTPS remotely. Redirects are refused, including same-origin redirects: configure the final URL.

Construct one client and reuse it; it is safe to share between threads. `timeout` (default 10
seconds) is a wall-clock deadline for each attempt, covering name resolution, connecting, sending
and reading the response headers and body, so an upstream that drips bytes slowly cannot hold the
caller past it. `total_timeout` (default `None`) additionally bounds the whole call: serializing and
validating the request, the `headers` callback, retries and backoff. A retry whose backoff would end
at or after it is not attempted. Without it, a call is bounded by `max_attempts` times `timeout` plus
backoff and the time spent in the `headers` callback.

The `headers` callback runs synchronously on the calling thread, and the SDK cannot interrupt it. A
callback that overruns `total_timeout` still holds the caller until it returns, but the SDK then
raises without opening a connection or sending anything. Give a callback that does I/O its own
timeout. Invalid input raises `ValueError` even when the deadline has also passed.

Both deadlines are met when the whole response body has been read in time and handed back before the
caller times out. Such a response is returned even if decoding and checking it finish slightly after
the deadline. A body completed at or after the deadline is discarded. If the worker thread is paused
after reading the body and has not delivered it when the caller times out, the call also fails closed
with a timeout. The deadline is checked before each write, so if writing the HTTP headers uses
up the budget, the body is never sent. A missed deadline raises `TransportError` whose `cause` is a
`TimeoutError`; it never returns a result, and a mutation that was sent may still have committed.
To enforce the deadline with only the standard library, each attempt's
blocking I/O runs in a short-lived daemon thread: when the deadline passes, the caller returns,
the attempt's socket is shut down, and its late result is discarded. An attempt stopped while
still resolving the host name finishes that lookup in the background but never sends the request.
`urllib` does not keep connections alive, so each attempt opens a new connection.

## API

- `authorize(resource, action)` returns `AuthorizationDecision`.
- `permissions(resource)` returns every configured action's decision for that resource.
- `describe_access(resource)` returns authorized membership/ownership information.
- `list_accessible(resource_type, action, limit=100, cursor=None)` returns one page.
- `audit_history(resource, limit=100, cursor=None)` returns one audit page.
- `execute_if_unchanged(command, expected_sharing_revision)` sends the observed sharing revision as an opaque string of 1–128 UTF-16 code units, matching the HTTP schema and `@rolebook/client`. A stale revision returns `SHARING_REVISION_CHANGED`; replaying a committed key returns `ALREADY_APPLIED`. A server without conditional execution returns HTTP 404 `UNKNOWN_OPERATION`.
- `execute(command)` sends a wire-shaped command with a required `idempotencyKey`.
- `explain(resource, action, *, subject=None, field=None)` returns `HttpInspectionResult` (see
  [Inspection](#inspection)).

Mutation helpers are `grant_role`, `change_role`, `revoke_member`, `transfer_ownership`,
`issue_invitation`, `accept_invitation`, and `revoke_invitation`. Each requires an explicit keyword
`idempotency_key`. They use Python keyword names such as `expires_at`, `membership_expires_at`,
`former_owner_role`, and `invitation_id`; wire dictionaries retain the HTTP API's camelCase keys.
Roles and actions are application-configured strings. Policy-specific enum generation is not included.

`expires_at` and `membership_expires_at` accept RFC 3339 strings or timezone-aware `datetime`
values; strings must use no fractional seconds or one to three fractional digits, matching the
server decoder. Datetimes serialize in UTC at millisecond precision. Results retain RFC 3339 strings.
String length bounds follow the server's UTF-16 code units, and lone surrogates are rejected.
A request whose arrays and objects nest deeper than 64 levels raises `ValueError` before anything
is sent, never `RecursionError`; no valid request nests more than 4.
On `change_role`, omitting `expires_at` keeps the membership expiry, `expires_at=None` clears it,
and a date sets it. Other optional expiry arguments must be omitted rather than supplied as `None`.

## Results, failures, and retries

HTTP 200 denials are ordinary typed result dictionaries with `allowed=False` or `ok=False`.
Inspect those flags before proceeding. JSON/wire response validation rejects malformed success
payloads with `ProtocolError`, including non-boolean permission values. The bundled schema is a
snapshot of the committed OpenAPI contract, validated using only its supported schema constructs;
it is not a general-purpose JSON Schema validator.

`SharingHTTPError` exposes `status`, `code`, `message`, and optional `issues`. `InvalidCursorError`,
`AccessibleListingError`, and `AuditHistoryError` are subclasses for documented HTTP 400 failures.
Two HTTP 503 errors carry an allowlisted `reason`, and the schema requires it on exactly those two
codes:

- `AccessListingUnavailableError` (a subclass, with `reason`) is raised when `list_accessible`
  answers HTTP 503 `ACCESS_LISTING_UNAVAILABLE`: the server could not read one consistent page.
- `HierarchyUnavailableError` (a subclass, with `reason`) is raised when any operation answers HTTP
  503 `HIERARCHY_UNAVAILABLE`: the tenant's hierarchy state cannot be used, and nothing was decided,
  listed or applied.

A missing or unknown reason, a reason on any other code, and `HIERARCHY_UNAVAILABLE` with a status
other than 503 are all `UNEXPECTED_RESPONSE`. A 503 is retried within the configured attempts like
any other. An `execute` result `{"ok": False, "code": "HIERARCHY_UNAVAILABLE"}` (or
`DELEGATION_UNAVAILABLE`, `INHERITED_SCOPE_UNSUPPORTED`) is an HTTP 200 domain refusal returned as an
ordinary result, not this error.
Malformed non-200 bodies retain their HTTP status with code `UNEXPECTED_RESPONSE`.
`TransportError` means a complete response was not received; a mutation may have committed. Its
`cause` attribute retains the underlying exception for explicit diagnostics; it is not included in
default exception text or automatically chained tracebacks. Treat that diagnostic data as sensitive.
`ProtocolError` also covers responses beyond `max_response_bytes` (4 MiB by default, the same
default as the Go and Rust SDKs; at most 16 MiB) and HTTP 200 bodies whose arrays and objects nest
deeper than 64 levels, the limit of `@rolebook/http`'s `parseStrictJson`; a deeper non-200 body is
`SharingHTTPError` with code `UNEXPECTED_RESPONSE`. Neither parsing nor validation raises
`RecursionError`, whatever the response. These classes
inherit `RolebookError`. Default exception text excludes server messages and response bodies.

Retries are **off by default** (`max_attempts=1`). Set `max_attempts=3` to opt in to transport and
HTTP 500/502/503/504 retries with exponential backoff and jitter. Request JSON and authentication
headers are captured once. Domain refusals, malformed responses, oversized responses, and HTTP
4xx are not automatically retried. Persist the complete intent and its key for recovery after a
process restart; the client does not maintain durable intent storage. Retry only under the same
actor and tenant and within the server's replay-retention window.

## Inspection

`explain` calls `sharing.explain`, the privileged current-state inspection, when the server
enables it. `subject` defaults to the authenticated actor; `subject` and `field` are keyword-only.

```python
result = sharing.explain(resource, "read", subject={"type": "user", "id": "alice"})
if result["ok"]:
    decision = result["explanation"]["decision"]
else:
    print(result["code"])  # INVALID_REQUEST, NOT_FOUND_OR_DENIED, RATE_LIMITED, INSPECTION_UNAVAILABLE
```

It mirrors `@rolebook/client` and is tested against the same wire fixtures. Only an HTTP 200 that
matches the `ExplainResult` schema, or exactly the fixed body of a 400, 404, 429, or 503, becomes a
result; the failure result is `{"ok": False, "code": ...}`. Every other response raises the usual
exception: `ProtocolError` for a 200 of the wrong shape, `SharingHTTPError` for anything else,
including a 404 with another body, a 401, and a 413 for a body over 8 KiB. A disabled server, a
hidden resource, a denied inspector, and an unavailable target are all `NOT_FOUND_OR_DENIED`.
`explain` is never retried, whatever `max_attempts` is: do not retry `INSPECTION_UNAVAILABLE`
automatically either. An inspection result is never a permission.

## Server compatibility

The SDK checks every response against a closed snapshot of the HTTP contract: unknown fields,
unknown result codes and changed types are rejected rather than guessed at, so an unrecognized
response can never be read as an allow. The Go and Rust SDKs follow the same policy. As a
consequence, if the server starts returning a field or code that this SDK version does not know,
every affected call raises `ProtocolError`, even though the server handled the request.

For mutations, **`ProtocolError` (like `TransportError`) does not mean the mutation failed**: it
may already have committed. Do not treat it as a refusal and do not create a new intent with a new
key. To find the outcome, resend the same saved command with the same `idempotency_key`, under the
same actor and tenant, within the server's replay-retention window: a committed mutation replays
as `ALREADY_APPLIED` and is not applied twice. If the replay also fails with `ProtocolError`,
upgrade the SDK first, or check the state with `describe_access` or `audit_history`. A lost
invitation token cannot be recovered this way (see below).

Use the SDK release built from the same Rolebook version as the server, and upgrade the SDK and
the server together. Deploy SDK upgrades to every client before, or at the same time as, a server
release that changes the response contract.

An `issue_invitation` result includes `invitation.token` only when `code` is `APPLIED`. A replay
returns `ALREADY_APPLIED` without a token. Never log the token or silently create a replacement
invitation when the first response was lost.

## Decision service

`DecisionClient` (module `rolebook.decisions`) is a client for the Rolebook decision service
(`rolebook/decision-service/v1`), a separate endpoint that runs Rolebook Core checks over HTTP.
Core is the only evaluator; the client only sends requests and classifies responses.

```python
from rolebook import DecisionAllowed, DecisionCheck, DecisionClient, enforce

decisions = DecisionClient(
    "https://decisions.example.com",
    token_provider=load_service_token,  # or token="..."
    timeout=2.0,
)
user = {"type": "user", "id": "alice"}
outcome = decisions.check("acme", user, {"type": "project", "id": "p1"}, "read")
enforce(outcome)  # raises DecisionRefused unless the outcome is DecisionAllowed

batch = decisions.check_batch(
    "acme",
    [
        ("a", DecisionCheck(user, {"type": "project", "id": "p1"}, "read")),
        ("b", DecisionCheck(user, {"type": "project", "id": "p1"}, "update", "title")),
    ],
)
batch.enforce_item("a")
```

- `check(scope_id, subject, resource, action, field=None)` posts to
  `/v1/scopes/{scope_id}/decisions:check`; `check_batch(scope_id, checks)` posts 1 to 100 checks
  with unique ids to `decisions:checkBatch`. `field` is omitted from the request when `None`.
- Outcomes are frozen dataclasses: `DecisionAllowed` and `DecisionDenied` (code `EXPLICIT_DENY`
  or `NOT_GRANTED`) carry the request id, pinned policy and `observed_at_ms`/`evaluated_at_ms`;
  `DecisionNoDecision` carries the service's error and status; `DecisionUnavailable` carries a
  short cause. In `rolebook.decisions` they are `Allowed`, `Denied`, `NoDecision` and
  `Unavailable`.
- Invalid local input (scope grammar, batch size, duplicate or malformed ids, invalid refs,
  action or field path) raises `ValueError` before token resolution or HTTP transmission.
  Every transport failure, timeout, redirect, oversized response, credential provider failure
  and response that violates the
  contract (media type, `Cache-Control: no-store`, a `Content-Encoding` other than a single
  `identity`, request id, closed objects, status/error pairing, `allowed`/`code` consistency) is
  `DecisionUnavailable`. Neither `DecisionNoDecision` nor `DecisionUnavailable` is ever a deny.
- A batch is either a whole-envelope refusal (`BatchOutcome.refusal`) or exactly one result per
  requested id in input order; anything else is `DecisionUnavailable` for the whole batch.
  `enforce_item(id)` and `enforce_all()` permit only `DecisionAllowed`; `enforce_all()` on a batch
  with no ids raises `DecisionRefused`.
- Each call is a single attempt with no retries, and redirects are never followed: the client
  always builds its own opener, whose only redirect handler refuses, so no opener can be
  injected and a redirect target never receives a request. For a private CA or mutual TLS pass
  `ssl_context=` an `ssl.SSLContext` (it requires an `https` base URL). `timeout` is a
  wall-clock deadline in seconds for that attempt. Responses above `max_response_bytes` (default
  1 MiB) are refused. The token never appears in the client's `repr`.

A remote `DecisionAllowed` is an observation at the decision point. It never fences a later SQL
write: a protected write still needs its own transactional check. The shared wire corpus in
[`sdks/conformance`](../conformance/README.md) is replayed by `tests/test_decisions.py`.

## Development

```sh
python -m pip install -r sdks/python/requirements-dev.txt
python -m pip install --no-build-isolation -e sdks/python
sh sdks/python/verify.sh
python sdks/tests/run.py --language python
```

`verify.sh` checks formatting/lint/types, runs unit tests, and builds a wheel and source archive.
The shared integration harness starts the real Rolebook HTTP handler over its memory fixture and
runs the SDK against it. It requires the repository's pinned Bun and built Core/Sharing/HTTP packages.

## Delegated authority

The Sharing client exposes `delegated_check`, `delegated_issue_root`, `delegated_issue_child`, `delegated_narrow`, `delegated_revoke`, `delegated_list_grants`, `delegated_resolve_outcome`. Narrowing uses one transport attempt because the server may have committed the revision change before a response was lost. Supply the grant selector for a check and keep the original intent and sealed handle for outcome recovery. An older or unconfigured server returns HTTP 404 with `UNKNOWN_OPERATION`. [Sharing HTTP contract](https://rolebook.dev/docs/http-api)
