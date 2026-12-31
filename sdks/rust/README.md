# Rolebook Rust SDK

For versioned GitHub releases and private installation, see [SDK distribution](../RELEASING.md).

A typed async client for the existing Rolebook Sharing HTTP API. Authorization remains on the
server. This crate is implemented in this checkout and is not yet published to crates.io.
Rust 1.96 or later is required; development and CI pin Rust 1.96.0 through rustup.

Add it to an application's `Cargo.toml` using the checkout path:

```toml
[dependencies]
rolebook = { path = "/absolute/path/to/rolebook/sdks/rust" }
tokio = { version = "1", features = ["macros", "rt-multi-thread", "time"] }
```

```rust,no_run
use rolebook::{Client, HeaderMap, HeaderValue, ResourceRef};

# async fn example() -> Result<(), Box<dyn std::error::Error>> {
let mut headers = HeaderMap::new();
let mut credential = HeaderValue::from_str("Bearer your-application-credential")?;
credential.set_sensitive(true);
headers.insert("authorization", credential);
let sharing = Client::builder("https://app.example.com/api/sharing")
    .headers(headers)
    .build()?;
let decision = sharing.authorize(&ResourceRef::new("project", "project_1"), "read").await?;
if !decision.is_allowed() {
    return Err("access denied".into());
}
// Perform the protected operation under your application's consistency model.
# Ok(())
# }
```

The client requires a caller-owned Tokio runtime. It creates no runtime and does not use a
blocking wrapper. The caller's Tokio runtime must enable its I/O and time drivers (the
standard `#[tokio::main]` setup does so). Construct it once and clone it cheaply for concurrent
requests. `Client` is
`Send + Sync`; operation futures can be awaited in an async service. For spawning a task, move
an owned client clone and request values into an `async move` block.

The host's `getContext` verifies credentials and establishes the actor and tenant. Neither the
SDK nor its request body can assert that authority. `header_provider` accepts a fast synchronous
`Fn() -> Result<HeaderMap, Error> + Send + Sync`; it runs once per logical operation, after request
validation. The SDK merges its output over a clone of static `headers`, replacing values only
for supplied names. An empty map retains all static headers. Avoid combining static credentials
with a per-user provider. Return an error if an expected credential is unavailable. The SDK
controls protocol headers and refuses redirects. Configure the final mount URL without `/v1`,
credentials, query or fragment, and use HTTPS remotely.

### Sharing one HTTP client

By default `build()` creates a private `reqwest::Client`. When credentials differ per caller (for
example a server that forwards each user's bearer token), build one `reqwest::Client` at startup
and pass a clone to `.http_client(...)` for each caller-scoped SDK client. Clones share one
connection pool and TLS configuration, so building a `rolebook::Client` per request is then cheap.
`rolebook::reqwest` re-exports the matching `reqwest` version:

```rust,no_run
use rolebook::reqwest::{self, redirect::Policy};
# fn example(token: &str) -> Result<(), Box<dyn std::error::Error>> {
// Once, at startup:
let shared = reqwest::Client::builder()
    .redirect(Policy::none())
    .retry(reqwest::retry::never())
    .build()?;
// Per caller:
let mut headers = rolebook::HeaderMap::new();
let mut credential = rolebook::HeaderValue::from_str(&format!("Bearer {token}"))?;
credential.set_sensitive(true);
headers.insert("authorization", credential);
let sharing = rolebook::Client::builder("https://app.example.com/api/sharing")
    .http_client(shared.clone())
    .headers(headers)
    .build()?;
# Ok(())
# }
```

With an injected client the SDK still enforces its own per-request `.timeout` (overriding the
client's), `.max_response_bytes`, request validation, header handling and retry policy. It cannot
change the injected client's own configuration, so the caller must:

- disable redirects with `redirect(Policy::none())`. reqwest follows up to ten by default. The
  SDK detects a followed redirect by comparing the response URL with the requested endpoint and
  fails with `Error::Protocol`, but by then the request has already been sent to the redirect
  target (reqwest drops `Authorization` and `Cookie` only on cross-origin redirects);
- disable reqwest's own retries with `retry(reqwest::retry::never())`, as the SDK's private client
  does. reqwest's default only retries HTTP/2 requests the server refused before processing;
- not enable a cookie store, default credential headers or a proxy you do not intend for Sharing
  traffic: they apply to every SDK request sent through that client.

## Operations and results

- `authorize(&resource, action)` returns `Decision::Allowed` or `Decision::Denied(code)`.
- `permissions(&resource)` returns `PermissionsResult::Evaluated(data)` or `Denied`.
- `describe_access(&resource)` returns `AccessResult::Described(data)` or `Denied`.
- `list_accessible(resource_type, action, limit, cursor)` returns one `AccessiblePage`.
- `audit_history(&resource, limit, cursor)` returns `AuditResult::Listed(page)` or `Denied`.
- `execute_if_unchanged(command, expected_sharing_revision).await` sends the observed sharing revision as an opaque string of 1–128 UTF-16 code units, matching the HTTP schema and `@rolebook/client`. A stale revision returns `SHARING_REVISION_CHANGED`; replaying a committed key returns `ALREADY_APPLIED`. A server without conditional execution returns HTTP 404 `UNKNOWN_OPERATION`.
- `execute(Command)` returns `MutationResult::Applied`, `AlreadyApplied`, or `Refused(code)`.
- Pass `Command::Leave { input }` with a `MutationInput` to `execute` or `execute_if_unchanged`
  to remove the caller's own direct membership when the server enables `allowLeave`.
- `explain(&resource, action, subject, field)` returns `ExplainResult::Explained(envelope)` or
  `Refused(code)` (see [Inspection](#inspection)).

HTTP 200 refusals are domain outcomes, not transport errors. Check the outcome before accessing
protected data. Closed wire codes and strict response validation prevent malformed success
payloads from becoming an allow. Server code enums are non-exhaustive for future crate releases;
unknown success or domain outcome codes produce `Error::Protocol`. Unknown HTTP error codes
produce `Error::Http` with `WireErrorCode::UnexpectedResponse` and retain the HTTP status.
Two HTTP 503 errors carry an allowlisted `reason`, and the schema requires it on exactly those two
codes. `list_accessible` maps HTTP 503 `ACCESS_LISTING_UNAVAILABLE` (the server could not read one
consistent page) to `Error::AccessListingUnavailable { status, reason, message }`. Every operation
maps HTTP 503 `HIERARCHY_UNAVAILABLE` (the tenant's hierarchy state cannot be used; nothing was
decided, listed or applied) to `Error::HierarchyUnavailable { status, reason, message }`. A missing
or unknown reason, a reason on any other code, and `HIERARCHY_UNAVAILABLE` with a status other than
503 are `UnexpectedResponse`. A 503 is retried within `max_attempts` like any other.
`MutationResult::Refused` with `MutationFailureCode::HierarchyUnavailable`,
`DelegationUnavailable` or `InheritedScopeUnsupported` is an HTTP 200 domain refusal, not this
error.
Roles, actions and resource types remain application-defined strings.

The Python and Go SDKs follow the same closed-contract policy, so a field or code added by a newer
server makes this crate return `Error::Protocol`, even though the server handled the request. For
mutations that error does not mean the mutation failed: resend the same persisted command with the
same idempotency key (a committed one replays as `AlreadyApplied`), or check the state after
upgrading. Use the crate release built from the same Rolebook version as the server and upgrade
them together.

Mutation helpers are `grant_role`, `change_role`, `revoke_member`, `transfer_ownership`,
`issue_invitation`, `accept_invitation`, and `revoke_invitation`. Every helper takes an owned
`MutationInput { resource, idempotency_key }`, followed by its command-specific fields.
`issue_invitation` returns `IssueInvitationOutcome`: a fresh `Issued` has a required invitation,
whereas `AlreadyApplied` has no token. The generic `execute` method checks the same invariant.

`Timestamp::parse` accepts RFC 3339 and normalizes offsets/fractions to UTC milliseconds before
sending. `Timestamp::from_datetime` accepts `chrono::DateTime<Utc>`; `as_utc` exposes a parsed UTC
value. Read timestamps are validated typed `Timestamp` values. On `change_role`, `None` preserves
expiry, `Some(ExpiryUpdate::Clear)` clears it, and `Some(ExpiryUpdate::Set(timestamp))` replaces it.
Other absent optional expiries use `None`. Input schemas are validated locally, so malformed
requests fail before network I/O; well-formed business refusals remain server outcomes.

## Inspection

`explain` calls `sharing.explain`, the privileged current-state inspection, when the server enables
it. Pass `None` for `subject` to inspect the authenticated actor; pass `None` for `field` for a
resource-wide check.

```rust,no_run
use rolebook::{Client, ExplainResult, ResourceRef};

# async fn example(sharing: &Client) -> Result<(), rolebook::Error> {
let resource = ResourceRef::new("project", "project_1");
let subject = ResourceRef::new("user", "alice");
match sharing.explain(&resource, "read", Some(&subject), None).await? {
    ExplainResult::Explained(envelope) => {
        let _decision = &envelope.decision;
    }
    ExplainResult::Refused(code) => {
        // INVALID_REQUEST, NOT_FOUND_OR_DENIED, RATE_LIMITED, or INSPECTION_UNAVAILABLE
        let _ = code.as_str();
    }
}
# Ok(())
# }
```

It mirrors `@rolebook/client` and the Python and Go SDKs, and is tested against the same wire
fixtures. Only an HTTP 200 matching the `ExplainResult` schema, or exactly the fixed body of a 400,
404, 429, or 503, becomes an `ExplainResult`. Every other response returns an `Error`:
`Error::Protocol` for a 200 of the wrong shape, `Error::Http` for anything else, including a 404
with another body, a 401, and a 413 for a body over 8 KiB. A disabled server, a hidden resource, a
denied inspector, and an unavailable target are all `InspectionFailureCode::NotFoundOrDenied`.
`explain` is never retried, whatever `max_attempts` is: do not retry `InspectionUnavailable`
automatically either. An inspection result is never a permission.

## Errors, retries and cancellation

`Error` distinguishes `Configuration`, `Transport`, `Http { status, code, message, issues }`, and
`Protocol`. Malformed non-200 error envelopes retain their status with `UnexpectedResponse`.
An HTTP 200 body whose arrays and objects nest deeper than 64 levels, the limit of
`@rolebook/http`'s `parseStrictJson`, is `Protocol`; a deeper non-200 body is `Http` with
`UnexpectedResponse`.
Default `Display` and `Debug` omit response bodies and server messages. `Transport` exposes the
underlying cause through `std::error::Error::source`, with its request URL removed. Commands and
invitation results implement redacted `Debug`; explicitly serializing an invitation still emits
its token and must be treated as secret data.

Retries are off by default: `.max_attempts(1)`. Opt in to 2–5 attempts for transport failures and
HTTP 500/502/503/504. The SDK captures exact serialized bytes and authentication headers once,
then applies bounded exponential backoff with jitter. Reqwest's internal retries are explicitly
disabled. Cookies are not stored automatically. Domain `CONFLICT`, other domain refusals, HTTP
4xx, malformed responses and oversized responses are never automatically retried.

`.timeout(Duration)` defaults to ten seconds per attempt, including reading the response.
`.max_response_bytes(n)` defaults to 4 MiB and permits at most 64 MiB; responses are bounded as
chunks arrive. To bound the entire operation, including retries, wrap the returned future in
`tokio::time::timeout` or use `tokio::select!`. Dropping the future stops local I/O and backoff.
**Cancellation does not roll back a server mutation.** It may already have committed. Persist the
complete intent and its key before sending; recovery must reuse that key and the same identity.

A lost invitation issuance response cannot be recovered by retry: the replay returns
`AlreadyApplied` without the one-time token. Never silently generate a replacement invitation.
Acceptance must authenticate the intended recipient and use a separate persisted intent key.

## Decision service

`DecisionClient` is a client for the Rolebook decision service (`rolebook/decision-service/v1`),
a separate HTTP service from Sharing. Rolebook Core, running in the service, is the only
evaluator; this crate only sends checks and classifies the answers.

```rust,no_run
use rolebook::{CheckRequest, DecisionClient, DecisionOutcome, ResourceRef};

# async fn example() -> Result<(), Box<dyn std::error::Error>> {
let decisions = DecisionClient::builder("https://decisions.example.com")
    .bearer_token("service-credential")
    .build()?;
let check = CheckRequest::new(
    ResourceRef::new("user", "alice"),
    ResourceRef::new("project", "p1"),
    "read",
);
let outcome = decisions.check("acme", &check).await?;
outcome.enforce()?; // Ok only for DecisionOutcome::Allowed
if let DecisionOutcome::Allowed(decision) = &outcome {
    let _ = (&decision.request_id, decision.evaluated_at_ms);
}
# Ok(())
# }
```

- `check(scope_id, &CheckRequest)` sends `POST {base}/v1/scopes/{scopeId}/decisions:check`;
  `check_batch(scope_id, &[BatchCheck])` sends `:checkBatch` with 1 to 100 items whose ids match
  `[A-Za-z0-9._-]{1,64}` and are unique. `field` is omitted when `None`.
- Each call returns `Err(InputError)` only for invalid local input (scope id grammar
  `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`, batch size and ids, invalid refs, action or field path), before any I/O.
- `DecisionOutcome` is `Allowed`, `Denied` (`EXPLICIT_DENY` or `NOT_GRANTED`), `NoDecision` (a
  well-formed service no-decision with its error code, status and request id) or
  `Unavailable(cause)`. Transport failures, timeouts, redirects, oversized responses and every
  response that violates the contract (media type, `Cache-Control: no-store`, a
  `Content-Encoding` other than a single `identity`, request id agreement, closed objects, status and error agreement, `allowed`/`code` agreement, safe
  integer timestamps, duplicate JSON members) are `Unavailable`, never a denial.
- `BatchOutcome` is `Completed { request_id, items }` with exactly the requested ids in input
  order (anything else is `Unavailable`), or a whole-envelope `NoDecision` or `Unavailable`.
  Item errors are restricted to the contract's item-error set.
- `enforce()`, `enforce_item(id)` and `enforce_all()` fail closed: they return `Ok(())` only for
  `Allowed`. `enforce_all()` on a batch with no items is `Err(Refused::EmptyBatch)`.

**A remote `Allowed` is an observation at the decision point. It never fences a later SQL
write**: a protected write still needs its own transactional check.

Each call makes one attempt with a two-second timeout by default (`.timeout`), and the response
is limited to 1 MiB (`.max_response_bytes`), enforced while reading. The private HTTP client never
follows redirects; a shared one passed to `.http_client` must be built with
`redirect(Policy::none())`, and a response from any URL other than the requested endpoint is
`Unavailable(Redirect)`. The SDK sends `Accept-Encoding: identity`. Disable automatic decompression
on a shared decision client with `.no_gzip().no_brotli().no_deflate().no_zstd()` so the SDK can
reject encoded responses even when another crate enables compression. `Debug` output never
contains the token. The client is tested against the shared [decision-service conformance corpus](../conformance/README.md).

## Example and verification

From the repository root, after setting the environment described in the
[HTTP guide](../../docs/HTTP_API_EXAMPLES.md):

```sh
cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- check
cargo +1.96.0 run --locked --manifest-path sdks/rust/Cargo.toml --example sharing -- grant
```

The example also supports `invite` and `accept`. `invite` writes the one-time secret to stdout;
redirect it to a private file, then supply `ROLEBOOK_INVITATION_FILE` for acceptance. The example
explicitly opts in to three attempts. It exits nonzero on denial or error.

From `sdks/rust`:

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
RUSTDOCFLAGS='-D warnings' cargo doc --locked --no-deps
cargo package --locked
```

`Cargo.lock` pins development/CI resolution while library dependency ranges allow compatible
updates in consumers. The embedded `src/schema.json` mirrors the HTTP OpenAPI components; a unit
test checks for drift in a repository checkout. The package includes this snapshot. The shared
`python3 sdks/tests/run.py --language rust` harness runs the SDK against the real HTTP handler;
it requires built Core/Sharing/HTTP packages and Bun. Integration tests skip when
`ROLEBOOK_TEST_URL` is absent; CI runs the harness explicitly so those tests execute.

## Delegated authority

The Sharing client exposes `delegated_check`, `delegated_issue_root`, `delegated_issue_child`, `delegated_narrow`, `delegated_revoke`, `delegated_list_grants`, `delegated_resolve_outcome`. Narrowing uses one transport attempt because the server may have committed the revision change before a response was lost. Supply the grant selector for a check and keep the original intent and sealed handle for outcome recovery. An older or unconfigured server returns HTTP 404 with `UNKNOWN_OPERATION`. [Sharing HTTP contract](https://rolebook.dev/docs/http-api)
