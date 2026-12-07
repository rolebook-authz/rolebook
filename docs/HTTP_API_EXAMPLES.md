# Using the Python, Go, and Rust SDKs with the HTTP API

The official Python, Go, and Rust SDKs wrap the same Sharing HTTP API as the TypeScript client.
They provide typed operations, structured errors, configurable authentication and timeouts, and
opt-in retries. Python and Go have no external runtime dependencies; Rust uses Reqwest, Tokio,
Serde, and Chrono. The examples below use these SDKs;
the JSON requests are included so applications in any language can also call HTTP directly.

- [Python SDK](../sdks/python/README.md) and [Python example](../examples/http/python/sharing.py).
- [Go SDK](../sdks/go/README.md) and [Go example](../examples/http/go/main.go).
- [Rust SDK](../sdks/rust/README.md) and [Rust example](../sdks/rust/examples/sharing.rs).
- [HTTP operations and errors](../packages/http/README.md) and [OpenAPI contract](../packages/http/openapi.json).
- [Mounting the server](../packages/server/README.md).
- [FastAPI, Go net/http, and Rust/Axum enforcement recipes](../examples/http/FRAMEWORK_RECIPES.md).

All three programs provide `check`, `grant`, `invite`, and `accept` commands. They print JSON to stdout
and exit with status 0 only for an allowed check or a successful mutation (`APPLIED` or
`ALREADY_APPLIED`). A denial, transport error, HTTP error, or malformed response exits with status 1.
The mutation commands change sharing state on the resource you configure.

## Install from this checkout

These SDKs are implemented in this repository; these instructions do not assume a published PyPI
release or Go module tag. For Python, create and activate a virtual environment, then install the
local package (Python 3.9 or later):

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install ./sdks/python
```

The Go example has its own module with a local `replace` pointing to `sdks/go`, so it uses this
checkout. Use Go 1.23 or later; the development toolchain is pinned to Go 1.27.3 in `go.mod`.
See the [Go SDK README](../sdks/go/README.md) for adding the module to another application.

The Rust crate requires the pinned Rust 1.96.0 toolchain through rustup. From this checkout:

```sh
rustup toolchain install 1.96.0 --profile minimal
cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- check
```

Rust is async-only in this release and uses a caller-provided Tokio runtime. The SDK does not
create a runtime. See the [Rust SDK README](../sdks/rust/README.md) for its typed outcomes and
application setup. An outer `tokio::time::timeout` can bound the entire operation; cancelling a
mutation locally does not prove the server did not commit it. Recover with the same saved intent
and idempotency key.

## Use the clients in your application

Python returns typed dictionaries with the wire's field names. HTTP/transport/protocol errors
raise `RolebookError` subclasses; a denied authorization is an ordinary result with `allowed: false`.

```python
import os
from rolebook import SharingClient

client = SharingClient(
    os.environ["ROLEBOOK_BASE_URL"],
    headers=lambda: {"Authorization": "Bearer " + os.environ["ROLEBOOK_TOKEN"]},
    timeout=10,
)
decision = client.authorize({"type": "project", "id": "project_1"}, "read")
if not decision["allowed"]:
    raise PermissionError(decision["code"])
```

Go returns structs and a separate error. Handle that error before using a result. The caller's
context cancels requests and retry waits:

```go
client, err := rolebook.NewClient(rolebook.Options{
    BaseURL: os.Getenv("ROLEBOOK_BASE_URL"),
    Headers: http.Header{"Authorization": {"Bearer " + os.Getenv("ROLEBOOK_TOKEN")}},
    Timeout: 10 * time.Second,
})
if err != nil {
    return err
}
decision, err := client.Authorize(ctx, rolebook.Ref{Type: "project", ID: "project_1"}, "read")
if err != nil {
    return err
}
if !decision.Allowed {
    return fmt.Errorf("access denied: %s", decision.Code)
}
```

The Go fragment belongs inside a function returning `error`, with a caller-supplied `ctx` and imports
for `fmt`, `net/http`, `os`, `time`, and `rolebook "github.com/rolebook-authz/rolebook/sdks/go"`.
The [complete example](../examples/http/go/main.go) supplies the executable setup.

Rust uses typed outcomes. Inside an async function returning `Result<_, rolebook::Error>`, with a
configured `client`, check the decision before doing the protected work:

```rust
let resource = rolebook::ResourceRef::new("project", "project_1");
let decision = client.authorize(&resource, "read").await?;
if decision.is_allowed() {
    // Perform the protected operation in your application's consistency model.
} else {
    // Refuse the operation.
}
```

| HTTP operation | Python | Go | Rust |
| --- | --- | --- | --- |
| `sharing.authorize` | `authorize` | `Authorize` | `authorize` |
| `sharing.permissions` | `permissions` | `Permissions` | `permissions` |
| `sharing.describeAccess` | `describe_access` | `DescribeAccess` | `describe_access` |
| `sharing.listAccessible` | `list_accessible` | `ListAccessible` | `list_accessible` |
| `sharing.auditHistory` | `audit_history` | `AuditHistory` | `audit_history` |
| `sharing.execute` | `execute` | `Execute` | `execute` |
| `sharing.explain` | `explain` | `Explain` | `explain` |

Each SDK also has helpers for granting, changing, and revoking membership, transferring ownership,
and issuing, accepting, and revoking invitations. Every mutation requires your own idempotency key.
For `change_role` / `ChangeRole`, omitted expiry keeps the existing value, Python `None` / Go
`ClearExpiry()` clears it, and an explicit timestamp sets it. Python accepts timezone-aware
`datetime` objects or RFC 3339 strings with at most three fractional-second digits, and returns
timestamps as strings; Go uses `time.Time`, and Rust uses a validated `Timestamp`. All date
objects serialize at millisecond precision. Rust represents unchanged expiry with `None`,
cleared expiry with `Some(ExpiryUpdate::Clear)`, and a new expiry with `Some(ExpiryUpdate::Set(...))`.

## Authentication and setup

Mount `createSharingHandler` in your application first. These examples assume the mount's final
URL is `https://api.example.com/api/sharing` and that **your application** accepts a bearer
credential in `Authorization`. Rolebook does not issue this credential or implement bearer-token
verification. Your handler's `getContext` must verify the credential and resolve a trusted
`{ tenantId, actor }`, including which tenant and actor the calling service may act for. A token
that only identifies a service is not permission to impersonate any user.

Do not put tenant IDs, actor IDs, assignments, or resource ancestry in the JSON body to establish
authority. The server derives the tenant and actor from `getContext`, and Sharing loads resource
state through your adapters. An absent authenticated context produces HTTP 401. If your host uses
another authentication scheme, adapt the examples' header construction to that scheme.

Run commands from the repository root. Set credentials through your normal secret-management
mechanism; the placeholders below are not usable tokens. Use HTTPS for a remote server. The examples
refuse redirects, so use the final URL, including its mount path but excluding `/v1`.

```sh
export ROLEBOOK_BASE_URL='https://api.example.com/api/sharing'
export ROLEBOOK_TOKEN='replace-with-an-authenticated-actor-credential'
export ROLEBOOK_RESOURCE_TYPE='project'
export ROLEBOOK_RESOURCE_ID='project_1'
export ROLEBOOK_ACTION='read'
export ROLEBOOK_ROLE='viewer'
```

Replace the resource ID, subject IDs below, action, and role with values configured in your
application. `read` and `viewer` are Sharing's action and member-role aliases, not necessarily Core
permission strings or policy role names. The resource must already exist and have initialized
sharing state. A grant target must be eligible in the tenant; issuing an invitation does not by
itself enroll its recipient in the tenant. The authenticated actor must have the appropriate
management permission, and Sharing enforces its delegation rules.

Choose one language for each operation:

```sh
python3 examples/http/python/sharing.py check
go -C examples/http/go run . check
cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- check
```

The SDKs distinguish HTTP errors, transport failures, and malformed responses from ordinary
authorization denials. All three refuse redirects and bound response sizes. Python uses synchronous
standard-library HTTP requests; Go accepts a `context.Context` for cancellation and deadlines; Rust uses async futures and Tokio.
None of these SDKs implements local authorization or accepts caller-supplied tenant authority.
The TypeScript client (`@rolebook/client`) applies the same response contract checks and the same
10-second default timeout (`timeoutMs`); see its [README](../packages/client/README.md).

## Check permission before accessing application data

`check` sends `POST {baseUrl}/v1/sharing.authorize`:

```json
{
  "resource": { "type": "project", "id": "project_1" },
  "action": "read"
}
```

An allowed result is `{ "allowed": true, "code": "ALLOWED" }`. A denial is also **HTTP 200**,
with `allowed: false` and `NOT_FOUND_OR_DENIED` or `FORBIDDEN`. The examples explicitly inspect
the result; a successful HTTP exchange is never sufficient authorization. In your application,
stop on denial or error and only read or change protected data after an allowed decision. The
decision describes the state evaluated; it does not make a later application database write atomic.

## Inspect a decision

`sharing.explain` is a privileged current-state inspection of why a subject is or is not allowed an
action. It is disabled unless the server's `sharing` root has inspection enabled (a root created
with an `inspection` configuration); see
[Inspection](../packages/server/README.md#inspection-sharingexplain). The example programs have no
command for it. `@rolebook/client` and the Python, Go, and Rust SDKs wrap it. The result is never a
permission.

`POST {baseUrl}/v1/sharing.explain` takes exactly the library input: `resource`, `action`, and the
optional `subject` (by default the authenticated actor) and `field`. Any other key, such as
`tenantId`, `actor`, or `context`, is refused. For example:

```json
{
  "resource": { "type": "project", "id": "project_1" },
  "action": "read",
  "subject": { "type": "user", "id": "owner" }
}
```

An explanation is HTTP 200 with `{ "ok": true, "code": "EXPLAINED", "explanation": { ... } }`. For
an owner allowed by an unconditional rule it can look like this:

```json
{
  "ok": true,
  "code": "EXPLAINED",
  "explanation": {
    "schema": "rolebook-inspection",
    "version": 1,
    "inspectionId": "fedcba9876543210fedcba9876543210",
    "mode": "current-state",
    "evaluatedAt": 0,
    "resource": { "type": "project", "id": "project_1" },
    "target": { "type": "user", "id": "owner" },
    "action": "read",
    "sharingRevision": "1",
    "policyDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "redactionVersion": 1,
    "capture": { "consistency": "captured-inputs" },
    "decision": {
      "allowed": true,
      "code": "ALLOWED",
      "permission": "project:read",
      "matched": { "effect": "allow", "role": "project_owner", "permission": "project:read" },
      "trace": [
        {
          "outcome": "matched",
          "effect": "allow",
          "role": "project_owner",
          "permission": "project:read",
          "details": {
            "ruleId": "project_owner:0",
            "reasonCode": "MATCHED",
            "condition": { "status": "absent" }
          }
        }
      ],
      "traceTruncated": false,
      "conditionTraceTruncated": false
    }
  }
}
```

The ordinary checks come first and are unchanged: 405, 403, 415, 401, and 500 when `getContext`
throws. A disabled server then answers the 404 below without reading the body. An enabled one reads
at most 8 KiB (or `maxBodyBytes`, when that is smaller): a longer body is the ordinary 413
`PAYLOAD_TOO_LARGE`, and one that is not UTF-8 or JSON is the ordinary 400. Every other failure is
one fixed body:

| Status | Body | When |
| --- | --- | --- |
| 400 | `{ "error": { "code": "INVALID_REQUEST", "message": "Invalid request" } }` | Not exactly the explain input |
| 404 | `{ "error": { "code": "NOT_FOUND_OR_DENIED", "message": "Not found or denied" } }` | Disabled, a missing or hidden resource, a denied inspector, or an unavailable target |
| 429 | `{ "error": { "code": "RATE_LIMITED", "message": "Rate limited" } }` | The limiter refused |
| 503 | `{ "error": { "code": "INSPECTION_UNAVAILABLE", "message": "Inspection unavailable" } }` | Any operational failure |

The 404 is byte-identical for all of those causes, headers included. Every response of the
operation has `Cache-Control: no-store`. The Python, Go, and Rust SDKs return their typed failure
results for exactly these four bodies and never retry an inspection, whatever their retry setting is.

## Grant a resource role

Choose a fresh, opaque idempotency key once for this user intent, for example a UUID generated by
your application, and persist it with the command. Keys must be non-empty and at most 128 UTF-16 code units (ordinary UUIDs fit).
The sample keys below stand for saved intent IDs: use different keys for different intents.

```sh
export ROLEBOOK_SUBJECT_ID='user_bob'
export ROLEBOOK_IDEMPOTENCY_KEY='grant-bob-project-1-intent-001'
python3 examples/http/python/sharing.py grant
# Or: go -C examples/http/go run . grant
# Or: cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- grant
```

This sends `sharing.execute` with:

```json
{
  "command": {
    "kind": "grantRole",
    "resource": { "type": "project", "id": "project_1" },
    "subject": { "type": "user", "id": "user_bob" },
    "role": "viewer",
    "idempotencyKey": "grant-bob-project-1-intent-001"
  }
}
```

Inspect `ok` and `code`. `{ "ok": false, "code": "FORBIDDEN" }`, for example, is a domain refusal
with HTTP 200. It must not trigger the protected action or an automatic retry with a new key.
The server enforces membership eligibility and the delegation ceiling; the caller supplies no
assignments or proof of authority.

## Issue an invitation

Use a different target from the member just granted above. Choose an expiry in the future within
your server's configured maximum invitation TTL. The following generates tomorrow's timestamp
once; save that exact value with the intent and do not regenerate it for a retry:

```sh
export ROLEBOOK_SUBJECT_ID='user_carol'
export ROLEBOOK_IDEMPOTENCY_KEY='invite-carol-project-1-intent-002'
export ROLEBOOK_INVITATION_EXPIRES_AT="$(python3 -c 'from datetime import datetime, timedelta, timezone; print((datetime.now(timezone.utc) + timedelta(days=1)).isoformat(timespec="milliseconds").replace("+00:00", "Z"))')"
```

`invite` sends `sharing.execute` with an `issueInvitation` command, a subject recipient, the
configured role, `expiresAt`, and the saved idempotency key. Dates are RFC 3339 strings, such as
`2026-11-08T12:00:00.000Z`. The example omits `membershipExpiresAt`, so acceptance creates a
membership without an expiry. To adapt an example for an expiring membership, add
`membershipExpiresAt` to its `issueInvitation` command with a timestamp later than the invitation
expiry; the examples do not expose an environment variable for this field. An email invitation instead uses
`"recipient": { "type": "email", "email": "carol@example.com" }`; your identity adapter must
match the accepting principal to that recipient authoritatively.

**A newly applied invitation returns a secret token on stdout.** Capture the result in a private
file outside the checkout instead of a terminal or application log. Create the temporary directory
once and keep its path for acceptance. These commands use a private umask and refuse to overwrite
an existing file. Run only one of the three clients:

```sh
export ROLEBOOK_INVITATION_FILE="$(mktemp -d)/invitation.json"
(umask 077; set -C; python3 examples/http/python/sharing.py invite > "$ROLEBOOK_INVITATION_FILE")
# Or:
(umask 077; set -C; go -C examples/http/go run . invite > "$ROLEBOOK_INVITATION_FILE")
# Or:
(umask 077; set -C; cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- invite > "$ROLEBOOK_INVITATION_FILE")
```

The shell creates the file before starting the program. If issuance fails before writing a result,
an empty file may remain. Remove only that empty file before retrying the same saved intent; a
non-empty file must be inspected and any original successful result preserved. A domain refusal
can also exit with status 1 while writing JSON, so a nonzero exit alone does not mean the file is empty.

On `APPLIED`, the result contains `invitation.id` and `invitation.token`. Deliver the token to the
recipient through your application's invitation flow. On `ALREADY_APPLIED`, the command succeeded
previously but the response contains **no token**. Preserve any original successful response; do
not overwrite it with a replay. If the first response was lost, retrying cannot recover the token.
Reconcile or revoke the outstanding invitation through your management flow before deliberately
issuing a replacement as a new intent. Do not silently create replacements inside the retry loop.

## Accept as the recipient

In the recipient's authenticated context, use their credential and a new idempotency key for
acceptance. For this local demonstration, `accept` reads the token from the saved response file;
in an application it would come from the invitation delivered to the recipient. Keep the original
resource type and ID. Do not accept using the inviter's credential or put the recipient's actor
identity in the request body.

```sh
export ROLEBOOK_TOKEN='replace-with-carols-authenticated-credential'
export ROLEBOOK_IDEMPOTENCY_KEY='accept-carol-project-1-intent-003'
# Keep ROLEBOOK_INVITATION_FILE pointing at the original successful invitation response.
python3 examples/http/python/sharing.py accept
# Or: go -C examples/http/go run . accept
# Or: cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- accept
```

The command is `acceptInvitation` with `resource`, `token`, and `idempotencyKey`. Sharing checks
the recipient and invitation expiry, and rechecks the creator's current authority on first
acceptance. A token alone is not an authenticated tenant membership. The example refuses to send
the acceptance when the saved file has no invitation token. After acceptance, `check` with the
recipient's credential checks their resulting access.

## Idempotent retries

The SDKs default to one attempt. These examples explicitly opt in to three attempts. Each SDK
serializes the request and captures authentication headers once per call, then retries those same
bytes and headers with bounded exponential backoff and jitter. They retry transport failures and HTTP 500, 502, 503, or 504; the latter three
may come from a gateway. They do not automatically retry HTTP 4xx, malformed successful responses,
or HTTP 200 domain refusals, including `CONFLICT`.

`CONFLICT` can mean that the server exhausted its retries for concurrent changes, or that an
idempotency key was reused with different command data. The examples surface it for the application
to handle. A revision race may justify a later retry of the unchanged saved intent; changing the
payload or generating a new key is not an automatic conflict remedy.

- Keep the **same tenant, actor, command, and idempotency key** for every attempt of the same
  intent. A refreshed credential must resolve to that same tenant and actor. The key is the JSON
  command's `idempotencyKey`, not an HTTP header.
- Persist the complete command and its key before sending if retries must survive a process
  restart. These examples take the key and command fields from the environment; they do not
  implement durable intent storage. Preserve exact expiry values too.
- A timeout or server error can occur after a commit. Retry the saved intent to discover whether
  it was applied. `ALREADY_APPLIED` is success, but never a source for an invitation token.
- Changing the payload under a used key is not a way to update a grant. Send a separately
  authorized command with a new key for a genuinely new intent. Replay records are subject to
  your adapter's retention policy; a pruned record no longer guarantees replay detection.

Rolebook's non-200 errors use an `error` object with `code`, `message`, and optional `issues`, for
example `{ "error": { "code": "UNAUTHENTICATED", "message": "..." } }` for HTTP 401. The SDK errors expose structured HTTP status and error codes without including response bodies or
credentials in their default error messages. Use the
[error table](../packages/http/README.md#errors)
when adding application-specific handling; in particular, fix authentication for 401 and do not
mistake HTTP 403 (`CSRF`) for an authorization decision returned as HTTP 200.
