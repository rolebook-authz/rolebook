# Axum Sharing authorization recipe

This isolated example uses the local Rust SDK to protect `GET /projects/{id}`. Resource type
`project` and action `read` are fixed in application code. Only the resource ID comes from the
route. It is an application recipe, not a framework dependency in the SDK.

`AppState::new(base_url, verifier)` stores the upstream URL, one shared `reqwest::Client` (a
single connection pool for all callers) and an asynchronous host session verifier. It returns an
error only if that HTTP client cannot be initialized. The verifier accepts request headers and returns `Some(caller_sharing_token)` only
after authenticating the host session. Return `None` for missing or invalid sessions. Use your
existing session service or verified token claims; unsigned actor/tenant headers cannot establish
identity. The Sharing credential must represent that same caller. Do not substitute a privileged
service credential. A production verifier should also bound its authentication work.

The guard creates a caller-scoped SDK client with a three-second upstream timeout and one attempt,
passing the shared HTTP client through `ClientBuilder::http_client`. That keeps each caller's
credential in its own SDK client while connections are pooled across requests; building the SDK
client per request is cheap. The shared client is built with redirects and reqwest retries
disabled and without a cookie store, because the SDK cannot reconfigure an injected client (see
the SDK README). The SDK still applies its own timeout and response size limit to every request.
Only the verified bearer credential is forwarded. Shared state contains no caller headers or
cached decisions. Missing/invalid host sessions produce 401, denied/missing resources produce
403, and every upstream error (including upstream 401, malformed responses and redirects)
produces 503. The protected handler runs only after an explicit allow.

`require_read` uses Axum's
[`from_fn_with_state`](https://docs.rs/axum/0.8.9/axum/middleware/fn.from_fn_with_state.html)
with `State`, `Path`, `Request`, and `Next`. Apply it as a route layer on the matching single-ID
route. The SDK call is awaited directly without spawning a detached task. Dropping the request
future cancels pending local HTTP work. A disconnected browser does not by itself guarantee that
a server framework drops every handler future; connect any host deadline/cancellation mechanism
to the request future explicitly. This guard performs a read-only authorization check.

## Local fixture demo

The binary uses **fake authentication for local tests only**: `Bearer host-owner` maps to the
fixture's `token-owner`, and `Bearer host-viewer` maps to `token-viewer`. Duplicate credentials
are rejected. The binary binds to `127.0.0.1:8002` and refuses upstream base URLs outside
`http://127.0.0.1[:port]`. Replace `fixture_session` before using this pattern in a real host.

From the repository root, with the Sharing fixture already running:

```sh
ROLEBOOK_BASE_URL=http://127.0.0.1:PORT/axum-demo \
  cargo +1.96.0 run --locked --manifest-path examples/http/rust/Cargo.toml
curl -H 'Authorization: Bearer host-viewer' http://127.0.0.1:8002/projects/project_1
```

## Verification

The shared harness starts the actual Sharing HTTP fixture and supplies `ROLEBOOK_TEST_URL`.
The integration test deliberately fails if the variable is absent, so invoke it through the
harness. It covers caller/resource isolation, forged headers, host auth errors, domain denial,
upstream failures, and protected-handler exclusion. A separate local TCP fixture proves that
cancel-on-drop reaches upstream and pending I/O does not block the single-threaded runtime.

```sh
cargo +1.96.0 fmt --manifest-path examples/http/rust/Cargo.toml --check
cargo +1.96.0 clippy --locked --manifest-path examples/http/rust/Cargo.toml --all-targets -- -D warnings
cargo +1.96.0 build --locked --manifest-path examples/http/rust/Cargo.toml
python3 sdks/tests/run.py --language rust --recipes
```

Rust 1.96.0 and direct example dependencies are pinned; the committed lockfile fixes transitive
versions. Registry publishing is disabled for this example crate.
