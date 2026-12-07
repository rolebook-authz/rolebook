# Decision-service wire conformance corpus

`decision-service-v1.json` is the versioned, language-neutral corpus for the
`rolebook/decision-service/v1` contract and its `rolebook/scalars-p1/v1` bodies. Every decision
client in this repository (Go, Python, Rust) replays it against a loopback stub, and the
TypeScript service tests check that each recorded request is admitted by the real service and each
recorded response classifies as stated with the reference response parser.

Each vector names an `operation` (`check` or `checkBatch`), the client `input`, the exact request
the client must send (`expectedRequest`: method, path and JSON body; the `Authorization` header is
`Bearer <client.token>` and `Content-Type` and `Accept` are the media type), the stub's `response`
(status, headers, raw body, and an optional `delayMs` past the client's `client.timeoutMs`), the
typed `expected` outcome and the fail-closed `enforce` verdict. `invalidInputs` must be refused
locally without sending anything.

Outcomes:

- `allowed`: a completed decision with `code: "ALLOWED"`;
- `denied`: a completed decision with `EXPLICIT_DENY` or `NOT_GRANTED`;
- `no_decision`: the service answered with a well-formed no-decision and its matching status;
- `unavailable`: the client could not prove a decision: transport failure, timeout, redirect, or any
  response that violates the contract (including any `Content-Encoding` other than a single
  `identity`).

`enforce` permits only `allowed`. A remote `Allowed` is an observation at the decision point; it
never fences a later SQL write, so a protected write still needs its own transactional check.

The corpus version only increases. A breaking change to the wire contract gets a new file.
