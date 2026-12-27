# HTTP SDK framework recipes

These examples enforce permission checks through an existing mounted Sharing HTTP handler.
They do not embed the TypeScript Core evaluator: Core's Hono, Express and Fastify adapters instead load a
trusted local binding and evaluate it inside the application process.

`python/fastapi_app.py` exposes `create_app(base_url, authenticate)`. The host callback verifies
its session and returns the **same user's** Sharing bearer credential, or `None`. The SDK runs
in a normal `def` dependency, which FastAPI dispatches to a thread pool. Do not change that
dependency to `async def` while calling the synchronous SDK. Thread cancellation cannot stop an
already-running Python HTTP call. The three-second SDK timeout is a wall-clock deadline for
each attempt, covering connecting, sending and reading the whole response.

`go/httpserver.RequireRead` returns `func(http.Handler) http.Handler`. Supply a host-session
verifier and a resource-ID resolver. Mount it on a concrete route after routing has populated
its parameters. The example uses `r.PathValue("id")`; with chi, supply a closure using its
route parameter API. The middleware passes `r.Context()` to the SDK, preserving cancellation
and deadlines. No chi dependency is required.

All three recipes fix resource type `project` and action `read` in application code. The URL supplies
only the resource ID; Sharing loads authoritative tenant-scoped state and decides access.
A protected application read must use that same tenant and resource, rather than trusting
caller-supplied tenant or actor headers. In production, integrate your real authentication
provider and credential forwarding/exchange protocol. Do not substitute a privileged service
account for the caller. No end-user credentials or permission results are cached globally.

The recipes return 401 for a missing/invalid host session, 403 for policy denial, and 503 for
an unavailable/malformed Sharing response or rejected upstream credential. None reaches the
protected handler. After host authentication, the Python recipe also returns 400 for a project ID
the Sharing API would refuse (it accepts 1-128 UTF-16 code units with no lone surrogate), without
calling the SDK. An upstream 401 after host authentication indicates a host-to-Sharing
credential/configuration failure; do not turn it into an ordinary policy denial.

## Rust and Axum

The [Axum recipe](rust/README.md) follows the same remote enforcement contract. Shared state
contains configuration and a host verifier; it creates a caller-scoped Rust SDK client per
request. It awaits authorization without blocking the runtime, maps host authentication,
policy denial and upstream failure to 401/403/503, and propagates dropped request futures
to the pending upstream request. Axum dependencies stay in the example crate.

## Run the loopback demonstration

The included demo factories use fixed fake sessions **only for the existing loopback test
fixture**, not production authentication. `Bearer demo-owner` maps to `token-owner`;
`Bearer demo-viewer` maps to `token-viewer`. Arbitrary actor/tenant headers are ignored.

From the repository root, build the fixture dependencies and start it:

```sh
bun run build
bun run --cwd packages/sharing build
bun run --cwd packages/http build
bun run sdks/tests/server.ts
```

The fixture prints an ephemeral URL. In another terminal, append an isolated scenario prefix:

```sh
export ROLEBOOK_BASE_URL=http://127.0.0.1:PORT/framework-demo
python3 -m venv /tmp/rolebook-recipes
/tmp/rolebook-recipes/bin/pip install -r examples/http/python/requirements.txt
PYTHONPATH=sdks/python/src:examples/http/python /tmp/rolebook-recipes/bin/python -m uvicorn fastapi_app:fixture_app --factory --host 127.0.0.1 --port 8080
```

Or run the Go server (Go 1.27.3):

```sh
cd examples/http/go
go run ./cmd/httpserver
```

Then use port 8080 for Python or 8081 for Go:

```sh
curl -i -H 'Authorization: Bearer demo-viewer' http://127.0.0.1:8080/projects/project_1
curl -i -H 'Authorization: Bearer demo-viewer' http://127.0.0.1:8080/projects/project_2
```

The first request succeeds; the second is forbidden even though both projects exist. A forged
`X-Actor-Id: owner` or `X-Tenant-Id` header does not change that decision.

The Rust demo uses port 8002 and `Bearer host-owner` / `Bearer host-viewer`; see its
[run commands](rust/README.md#local-fixture-demo). These names are fixture credentials,
not production authentication.

## Verify

The shared harness starts and stops the real fixture on an ephemeral port. Python's pinned
example/test dependencies are separate from the standard-library-only SDK:

```sh
/tmp/rolebook-recipes/bin/python sdks/tests/run.py --language python --recipes
python3 sdks/tests/run.py --language go --recipes
python3 sdks/tests/run.py --language rust --recipes
```

Ensure `bun`, the selected language toolchain, and Rust 1.96.0 via rustup for Axum are on `PATH`. The tests cover real handler allow/deny responses,
resource isolation, missing/invalid sessions, spoofed identity headers, upstream credential
failure, malformed/unavailable upstream responses, Python execution off the event-loop thread,
Go request cancellation reaching the upstream server, and Rust future-drop cancellation
reaching the upstream socket. Rust also checks concurrent caller isolation and duplicate credentials.

References: [FastAPI dependency concurrency](https://fastapi.tiangolo.com/async/),
[FastAPI testing](https://fastapi.tiangolo.com/tutorial/testing/), and
[Go request contexts](https://pkg.go.dev/net/http#Request.Context).
