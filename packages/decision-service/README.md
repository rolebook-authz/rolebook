# @rolebook/decision-service

A framework-neutral Fetch handler for the `rolebook/decision-service/v1` protocol:
authenticated, per-scope Rolebook Core checks over HTTP, with authority loaded by a trusted
provider that the deployment registers. Core (`@rolebook/core`) is the only evaluator. Request and
authority bytes are admitted under the shared `rolebook/scalars-p1/v1` profile through
[`@rolebook/scalars-p1`](../scalars-p1/README.md). The semantic profile is `rolebook/core-v4`.

This is a general Core check service, separate from the Sharing HTTP API. The root entry has no
network listener, database or identity vendor; the optional subpath entries below add a hardened
HTTP/TLS listener (`/server`), JWKS and mTLS credential verifiers (`/jwks`, `/mtls`) and read-only
Sharing authority providers (`/sharing-postgres`, `/sharing-sqlite`). There is no control plane,
policy-write API, graph resolver, simulation, listing, explanation, protected-write protocol,
native evaluator or remote execution engine. The Go, Python and Rust decision clients in `sdks/`
are HTTP clients of this service; Core stays the only evaluator.

Every budget below was **CHOSEN, NOT MEASURED**. None is a performance promise.

## Production gates

Exposing an endpoint needs, per deployment:

- a credential verifier qualified against its real issuer, audience, expiry, revocation and key
  custody. `/jwks` and `/mtls` are first-party verifiers; their configuration (issuer, audience,
  trust anchors, identity table) is still the deployment's to qualify. There is no allow-all
  default;
- an authority adapter qualified against its real source with the executable authority-profile
  contract (below). `/sharing-postgres` and `/sharing-sqlite` ship such a qualification suite
  against the real Sharing tables;
- a trusted HTTP host that terminates TLS, rejects duplicate headers and normalizes the raw request
  target before constructing the `Request`, and owns rate limiting and connection teardown. `/server`
  is one; any other host must do the same;
- workload evidence for the chosen budgets.

The fake verifier, memory authority adapter and clocks in `tests/` are demonstration only. Passing
these tests says nothing about a production verifier's or source's correctness.

## Use

```ts
import { createDecisionService } from "@rolebook/decision-service";
import { randomBytes } from "node:crypto";

const service = createDecisionService({
	clock: { wallNowMs: () => Date.now(), monotonicNowMs: () => performance.now() },
	randomBytes: (length) => new Uint8Array(randomBytes(length)),
	credentialVerifier: myQualifiedVerifier,
	initialRegistry: {
		grants: [
			{
				credentialId: "cred-billing",
				actorId: "svc-billing",
				scopeId: "acme",
				operations: ["check", "check_batch"],
				subjectSelector: { kind: "any_in_scope" },
			},
		],
		scopes: [
			{
				scopeId: "acme",
				generation: "acme-2026-11-12",
				modelId: "main",
				policyGeneration: "policy-41",
				policyP1: policyBytes, // raw P1 bytes of a Rolebook policy, at most 1 MiB
				authorityProfileId: "acme-directory/v3",
				provider: myQualifiedAuthorityAdapter,
				maxFactAgeMs: 5000,
			},
		],
	},
});

// Mount `service.fetch` in a trusted host (Bun.serve, a Node adapter, a framework route).
Bun.serve({ port: 8080, fetch: service.fetch });
// or, passing only the request:
Bun.serve({ port: 8080, fetch: (request) => service.fetch(request) });
```

Both forms are equivalent. Bun calls `fetch(request, server)`; the service recognizes a host
runtime's own callback context in the second position (an object whose prototype is neither
`Object.prototype` nor `null`, such as Bun's `Server`) and ignores it as no transport. Neither form
supplies a peer certificate, so neither authenticates under `transportAuth: "mtls"`.

`createDecisionService(config)` returns `{ fetch, replaceRegistry, close }`. The optional
`transportAuth` (`"bearer"` by default) selects which caller evidence authenticates; see
[Transport identity](#transport-identity). The configuration is
copied, validated and frozen; an invalid one throws `TypeError`. Clock, verifier, provider and
random functions are captured at construction or registration, so mutating the passed objects later
has no effect. Configuration objects and arrays are closed: an array may own only `length` and its
indices (no holes, accessors, symbol keys or other named properties, enumerable or not), and an
object only its documented fields as enumerable data properties. These closed records (the
configuration, registry, grants, scope deployments, subject selectors, verifier identities and
provider results) are read through property descriptors, so their accessors are refused without
being called; a Proxy's traps (for example `getPrototypeOf` or `ownKeys`) do still run while it is
inspected, and a throwing trap is a refusal. The dependency methods are different: `wallNowMs`,
`monotonicNowMs`, `verify` and a provider's `load` are looked up with an ordinary property read,
which runs a getter if one is defined, once at construction or registration.

- `fetch(request, transport?)` never rejects. `transport` carries server-only connection facts from
  the trusted host (the verified TLS peer certificate); it is never read from headers. A host
  runtime's callback context in that position is ignored, never identity evidence.
- `replaceRegistry(next)` validates and compiles the whole registry, then publishes it with one
  pointer swap. A failure throws and keeps the old registry. The call is synchronous. A policy whose
  bytes are identical to one in the current registry, or to another scope's in the same call, is
  not compiled again; compiled policies are kept only while the current registry uses them.
- `close()` refuses new calls (503 `service_busy`), aborts active work and resolves once every
  started verifier and provider callback has settled. It cannot kill a JavaScript promise; a wedged
  process needs an operational restart. The closed state is published before any abort listener
  runs, so a reentrant `close()` returns the same promise and a reentrant `fetch` is refused before
  its verifier is called. A callback must not wait for that promise before settling: the promise
  waits for the callback.
- Once a request has its outcome, no further verifier or provider call starts for it: a batch
  stops scheduling queued items on any whole-request outcome, and a held call that settles late
  only releases its own permits.

The root entry's only runtime export is `createDecisionService`; everything else is TypeScript
types. The subpath entries are independent and optional:

| Entry | Exports |
| --- | --- |
| `@rolebook/decision-service/server` | `createDecisionServer`, `runDecisionServer` |
| `@rolebook/decision-service/jwks` | `createJwksCredentialVerifier` |
| `@rolebook/decision-service/mtls` | `createMtlsCredentialVerifier`, `createCompositeCredentialVerifier` |
| `@rolebook/decision-service/sharing-postgres` | `createPostgresSharingAuthorityProvider` |
| `@rolebook/decision-service/sharing-sqlite` | `createSqliteSharingAuthorityProvider` |

## Routes and media type

- `POST /v1/scopes/{scopeId}/decisions:check`
- `POST /v1/scopes/{scopeId}/decisions:checkBatch`

`scopeId` matches `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. Any query (even an empty `?`), fragment, percent
encoding, extra or trailing slash is 404. Another method on an exact route is 405 with
`Allow: POST`. Fetch has already normalized dot segments and dropped some raw bytes; refusing
those, and duplicate headers, is the trusted host's job.

The request `Content-Type` is `application/vnd.rolebook.decision-service.v1+json`, optionally with
exactly one `charset=utf-8`. `Content-Encoding` must be absent or `identity`. Both refusals are 415.
Every response has that media type, `Cache-Control: no-store` and `X-Request-Id`; 401 adds
`WWW-Authenticate: Bearer`. No cookies, redirects, CORS or negotiation.

## Request bodies

```json
{
	"contract": "rolebook/decision-service/v1",
	"semanticProfile": "rolebook/core-v4",
	"scalarProfile": "rolebook/scalars-p1/v1",
	"model": { "kind": "current" },
	"freshness": { "kind": "captured_inputs" },
	"check": {
		"subject": { "type": "user", "id": "alice" },
		"resource": { "type": "project", "id": "p1" },
		"action": "read",
		"field": "title"
	}
}
```

A batch replaces `check` with `checks: [{ "id": "a", "check": { ... } }]`, 1..100 items with unique
ids matching `[A-Za-z0-9._-]{1,64}`. All objects are closed and omission is the only absence marker.
Refs use Core's grammar (safe-name type, opaque id of 1..128 UTF-16 units), `action` is a concrete
safe name, and `field` is Core's concrete field path. The request carries no facts, hints,
context, principals, assignments, policies or attestations.

Preflight order, first failure wins: object and profile string types (`malformed_input`); profile
values (`unsupported_profile`); `model.kind` (`unsupported_model`, including any revision); then
`freshness.kind` (`unsupported_freshness`, including `at_least` and checkpoints); then every closed
shape and id uniqueness in input order (`malformed_input`); then bound-subject authorization of every
item (403 `forbidden`); then the pinned policy's resource types and actions in input order
(`malformed_input`). Nothing is loaded before the whole envelope passes, and a refused batch has no
item index or partial results.

## Stages

Route and method; fixed headers, media type and declared `Content-Length`; authentication, under its
own verification budget; service-instance admission; atomic capture of the registry, scope deployment, compiled policy and grant;
scope and operation authorization; scope admission; body streaming, P1 and preflight; providers;
Core; final abort, clock, deadline, configuration and freshness checks; response. The first failed
stage wins, so an authentication failure never reads the body and outranks any body error.

`Content-Length`, when present, must be one nonnegative decimal (else 400). A valid value above the
cap is 413. The body is streamed and counted; crossing the cap is 413 at that chunk, and a stream
that contradicts a declared length is 400. Each chunk is copied before the next read (so a producer
reusing its buffer cannot rewrite bytes already read), a chunk larger than the remaining allowance
is refused without being copied, and empty chunks are skipped, so the reader retains at most the
cap in private copies. Raw-byte and decoded P1 budget breaches (`depth`,
`values`, `members`, `entries`, `string bytes`) are 413; every other P1 refusal is 400.

## Authentication and grants

`Authorization` must be exactly one `Bearer <token>` field of at most 8192 ASCII bytes: case-
insensitive scheme, one space, `[A-Za-z0-9._~+/-]+=*`. Anything else is 401 without calling the
verifier. Under `transportAuth: "mtls"` or `"bearer_or_mtls"` a verified peer certificate can stand
in for the header ([Transport identity](#transport-identity)). A comma-coalesced duplicate fails the grammar. The verifier gets the whole header, an
`AbortSignal` and a monotonic deadline. `null` is 401; a throw or a malformed result is 503
`authentication_unavailable`; its deadline is 504. There is no anonymous fallback.

A grant maps exactly one (credentialId, actorId) pair to one scope and its operations. Unknown
scope, other scope, other actor and ungranted operation are the same 403 `forbidden`. A `bound`
grant may only check its own subject; `any_in_scope` may check any subject in the scope but never
impersonates or delegates.

## Transport identity

A host passes connection facts beside the `Request`: `service.fetch(request, { peerCertificate })`.
`peerCertificate` is a `VerifiedPeerCertificate` (SHA-256 fingerprint of the DER bytes as 64
lowercase hex, subject and issuer DNs, `TYPE:value` subject alternative names, uppercase serial,
validity window) that the host's TLS stack already verified against its trust anchors. The service
never builds one from headers, and a host must not either, except behind an explicitly trusted
mTLS-terminating proxy hop (see the server's `proxyClientCertificate`). A malformed `transport`
argument (a plain `{ ... }` record with unknown fields or an invalid `peerCertificate`, an array,
`null` or another primitive) is a host fault: 500 `internal_fault`, before the verifier runs. A host
runtime's own callback context, such as the `Server` Bun passes from `Bun.serve({ fetch })`, is not
a transport record: it is ignored as no transport.

| `transportAuth` | Authenticates with |
| --- | --- |
| `"bearer"` (default) | one Bearer `Authorization` header, exactly as before |
| `"mtls"` | a verified peer certificate |
| `"bearer_or_mtls"` | either |

A present but malformed `Authorization` header is always 401 and never falls back to the
certificate. Missing both is 401 without calling the verifier. The verifier receives the header
(or `undefined`) and, when the host supplied one, `transport`; its `null` is 401 and its throw 503
`authentication_unavailable`, as for Bearer tokens. Under `"mtls"` a present header is still
grammar-checked (401 when malformed) but is never passed to the verifier, whose `authorization` is
always `undefined` there: identity comes from the certificate alone, so a valid Bearer token can
never authenticate a CA-valid certificate no identity is registered for. Header-first dispatch
applies only under `"bearer_or_mtls"`.

## Registry generations

Each successful publication clones every grant and deployment record. A request captures the
registry once after authentication and, immediately before responding, requires its deployment and
grant records to still be current. Any replacement, even of another scope or with identical
content, makes captured requests 503 `configuration_changed` (never retried). That final guard runs
after every application callback of the request, including `onDiagnostic` calls for items found
stale at response time (a callback may legally call `replaceRegistry`); nothing application-defined
runs between the last guard and the return, and abort notices to still-running callbacks are
delivered on a later task. The guard itself is bounded: one wall sample (response-time freshness),
one monotonic sample against the overall deadline, then checks that read no clock: request abort
(client disconnect 504, `close()` 503 `service_busy`) and registry identity. Because the clock
functions are configured code that may close the service, abort, replace the registry or move the
other clock, those plain checks always come after both samples. This is an observation at the decision point, not a transaction fence
for any later write.

Reusing a (scopeId, generation) with different configuration, or a (scopeId, policyGeneration)
with different policy bytes or model, is refused for the life of the instance, also after the scope
was removed. A generation's configuration includes the identity of the provider object and of the
`load` callback captured from it, so assigning a new `load` to the same provider object needs a new
generation. Data the provider reads from its source may change freely under one generation. The policy digest is SHA-256 of Core's `canonicalPolicyJson`, which excludes the policy
`version`, so the generation fields, not the digest, pin a policy.

## Authority providers

`provider.load(input)` receives the scope, actor, subject, resource, permission, optional field,
model, policy generation and digest, request and item ids, an `AbortSignal` and a monotonic deadline.
It returns `{ kind: "complete", bytes }`, `{ kind: "not_found" }` or `{ kind: "unavailable" }`.

`complete` bytes (copied before use, at most 1 MiB) are one P1 `AuthorityDocument`:

```json
{
	"authorityProfileId": "acme-directory/v3",
	"scopeId": "acme",
	"modelId": "main",
	"policyGeneration": "policy-41",
	"policyDigest": "<64 hex>",
	"observedAtMs": 1794480000000,
	"sourceRevision": "r9182",
	"complete": true,
	"binding": { "subject": { "type": "user", "id": "alice" }, "assignments": [] },
	"resource": { "ref": { "type": "project", "id": "p1" }, "ancestors": [], "attributes": {} }
}
```

Every pinned field must equal the server's capture, `binding.subject` must be the requested subject
and `resource.ref` the requested resource; otherwise 503 `authority_invalid`. The binding and
resource then go to `createAuthorizer(policy, { onInternalError }).bind(binding).check(...)`
unchanged. `sourceRevision` is opaque evidence, not an ordering token, checkpoint or write fence.

| Provider outcome | Result |
| --- | --- |
| `not_found` | 403 `subject_or_resource_unavailable` (or that batch item) |
| `unavailable`, throw | 503 `authority_unavailable` |
| other shape, invalid bytes, mismatch | 503 `authority_invalid` |
| deadline | 504 `deadline_exceeded` |
| `observedAtMs` in the future or older than `maxFactAgeMs`, at validation or at response | 503 `authority_unavailable` |

There is no fallback to cached facts, caller facts, another provider, empty authority or a deny.
`not_found` never becomes empty authority; an empty assignment set comes only from a complete
document. Optional facts missing from a complete document keep Core's unknown/exists semantics.

### Trust boundary

The service cannot prove that a trusted adapter's `complete: true` document is complete. A dishonest
or careless adapter that leaves out a deny assignment produces an allow the service cannot detect
(`tests/s11-authority-profile.test.ts` shows this). That residual trusted-producer assumption is
discharged only by qualifying each adapter with an authority-profile contract proving source
ownership and scope isolation; complete assignments including denies and flat memberships; complete
ordered ancestry; resource existence; the sources of subject, resource and context attributes; the
meaning of `sourceRevision` and `observedAtMs`; and confirmed absence versus unavailability.
`tests/fixtures/authority-profile-contract.ts` is an executable example of such a contract, run
against a demonstration in-memory source whose tenants deliberately reuse user, team and resource
ids with conflicting memberships, grants, attributes and context. Each clause has its own faulty
adapter as a negative witness (`tests/s11-authority-profile.test.ts`). That is demonstration
evidence that the contract discriminates; it qualifies no production adapter, which needs the same
clauses run against its real source with that source's own oracle.

Adapters must produce raw P1 bytes, or document their own source-to-P1 serialization contract.
Never stringify arbitrary JavaScript values and claim original-token conformance: a producer that
already rounded a decimal cannot prove the original spelling met P1. String ids are never parsed as
numbers.

Providers and verifiers must be nonblocking. The service cannot pre-empt synchronous plugin code
and supplies no CPU isolation; a synchronous call that overran its deadline is discarded.

## Sharing authority providers

`@rolebook/decision-service/sharing-postgres` and `/sharing-sqlite` export
`createPostgresSharingAuthorityProvider(options)` and `createSqliteSharingAuthorityProvider(options)`:
first-party `AuthorityProvider`s that read Rolebook Sharing's own tables. They take any Sharing
`ParameterizedSqlExecutor` / `ParameterizedSqliteExecutor` and add no runtime dependency.

Options are validated, copied and frozen at construction (a defect throws `TypeError`):
`executor`; `scopeBindings` (a `Map` of scope id to `{ tenantId, authorityProfileId }`, explicit,
never defaulted); `resources` (per resource type: `table`, `tenantColumn`, `idColumn`,
`sharingTablePrefix`, `ownershipRole`, `memberRoles`, optional `attributeColumns`, optional
`hierarchyControl: { schema?, prefix? }`); `identityProjection` (`table`, `groupSubjectTypes`,
default `["team"]`); `policyStoreTablePrefix` (default `rolebook`); `subjectTypes` (default
`["user"]`). Register the scope with the binding's `authorityProfileId` and the live policy
generation as `policyGeneration`. `hierarchyControl` names the descriptor's Sharing hierarchy
control profile: `prefix` defaults to `rolebook_control`; on PostgreSQL `schema` defaults to the
resource table's schema and is required when `table` is unqualified (the session `search_path` is
never consulted); SQLite always reads `main` and refuses any other schema. Custom roles are refused
at construction: a `memberRoles` key starting `custom:`, or a `memberRoles` value or `ownershipRole`
starting `rolebook.custom.`. Bind each scope to the tenant id exactly as the key columns store it
(PostgreSQL reads every key back as `::text`, so a `uuid` tenant is its canonical lowercase form).

v1 scope: static policy only (the scope's pinned generation must be the live one; no rollover),
flat resources (`ancestors: []`) of tenants never enrolled in a Sharing hierarchy, no nested teams,
no custom roles.
Each load is one read-only snapshot (PostgreSQL: serializable, `SET TRANSACTION READ ONLY`; SQLite:
deferred). Its first statement reads the database clock once, the active policy pointer and the
pinned policy document. Then, in order: the hierarchy enrollment probe; the resource row; the
subject's local identity projection; the owner row; the members held by the subject or its
projected groups.

The probe reads the control profile's `<prefix>_hierarchy_admission`,
`<prefix>_tenant_writer_barrier` and `<prefix>_group_graph` tables. A tenant with an admission row
or a set `enrollment_lifecycle` barrier mark is enrolled. A tenant with a team graph row uses nested
teams, even without either of those marks. The provider reads memberships of the subject and its
projected groups only, so a deny held by a parent team would be missing; it answers `unavailable`
instead, as Sharing refuses direct-only reads of the same tenant. The tenant key is compared case-insensitively and
by its canonical UUID spelling, so an alias of an enrolled tenant is refused too. The pinned policy
document must declare the requested type without `parent` or `recursive`.

Every key column a statement filters on (resource tenant and id, projection tenant, subject type
and id, owner and member tenant and resource) is read back and compared with `===` before the row
is used, so a case-insensitive collation or a cast never serves one identity as another.

Expiry is judged by the database at its own precision against the one captured instant. PostgreSQL
passes the instant back as microsecond UTC text (`$1::text::timestamptz`) and evaluates
`expires_at <= instant`. Every value the provider casts is bound as `text`, so postgres.js, which
serializes a parameter by the type PostgreSQL describes for it, sends it unchanged as `pg` and
PGlite do. SQLite compares its integer milliseconds. Only `observedAtMs` is rounded
down to milliseconds. Projection JSON (`assignments`, `groups`, `attributes`) and the policy
document are admitted only as P1, so duplicate keys and numbers outside P1 fail closed.

Assignments are projection assignments, ownership (`self`) and live mapped memberships, deny roles
included, sorted; `principals` are the projected groups. Documents are encoded by a strict P1
serializer and re-parsed before they are returned. `sourceRevision` is `pg-`/`sqlite-` + SHA-256
of the policy generation, projection revision, owner and member rows.

| Source state | Result |
| --- | --- |
| scope not in `scopeBindings` | `unavailable` |
| live generation or `sha256:` digest differs from the scope's, or generation 0 | `unavailable` |
| tenant (or a case or UUID alias of it) has a hierarchy admission row or barrier enrollment mark | `unavailable` |
| tenant (or a case or UUID alias of it) has a team graph (nested teams), whatever its state | `unavailable` |
| hierarchy control tables missing, probe error or non-boolean verdict | `unavailable` |
| pinned policy document missing or not P1, requested type absent, or declares `parent`/`recursive` | `unavailable` |
| resource type or subject type not configured | `not_found` |
| no resource row in the bound tenant | `not_found` |
| a returned row's stored key differs from the requested key (for example, another case under `NOCASE`/`citext`) | `unavailable` |
| no projection row (the projection is complete, so a gap is never absence) | `unavailable` |
| projection expired at the database clock, whether eligible or not | `unavailable` |
| unexpired projection with `eligible = false` | `not_found` |
| live member role not in `memberRoles`, or a `custom:` stored label | `unavailable` |
| projection assignment role starting `custom:` or `rolebook.custom.` | `unavailable` |
| projection JSON not P1 (duplicate key, unsafe or overflowing number) | `unavailable` |
| missing owner row, malformed row, invalid expiry, non-P1 attribute value | `unavailable` |
| membership expired at the database clock | omitted |
| driver error, closed database, aborted signal | `unavailable` |

`not_found` is only ever confirmed absence; no fault becomes `not_found` or empty authority.

Qualification evidence: `tests/fixtures/sharing-authority-contract.ts` is an executable contract
whose oracle is computed from its declarative seed, run by `tests/s16-sharing-authority-postgres`
(PGlite, PGlite with the installed postgres.js serializers, and `createPgExecutor` and
`createPostgresJsExecutor` on a real server) and `-sqlite` (bun:sqlite) against tables, hierarchy
control tables included, created by the real Sharing migrations. Two tenants reuse user, team and
resource ids with conflicting owners, memberships, deny roles and attributes. A third tenant carries
the hierarchy barrier enrollment mark: its folder parent holds an ancestor deny while the child
resource shows only a direct allow. A fourth uses nested teams without any enrollment: a parent team
holds a deny that the subject's own rows do not show. Clauses: existing pairs complete and P1; assignments exact
including denies; principals exact; subject and resource attributes exact; flat ancestry; scope
echo; `observedAtMs` within database-clock readings around the load; stable `sourceRevision`;
isolation under id reuse; confirmed absence; `unavailable` for generation, digest and unknown-scope
mismatches, custom roles, unprojected subjects, expired projections (an expired ineligible one
included), the enrolled tenant and the nested-team tenant under their own ids and an alias, missing control tables and an
unreachable database; expired memberships omitted. Each clause has a faulty-adapter negative witness
the contract catches (omitted denies, cross-tenant fallback, ignored live policy, ignored
enrollment or team graph, a projection gap or an ineligible row read as absence before its expiry, unavailable
reported as `not_found`, stale clock, and more). An end-to-end test through `createDecisionService`
shows `ALLOWED`, `EXPLICIT_DENY`, 403 `subject_or_resource_unavailable` for another tenant's
resource and 503 `authority_unavailable` after a policy activation. Further tests, run through each
of those PostgreSQL drivers, serve a deny membership expiring 500 microseconds after the load's
instant, in the same millisecond, omit a grant expiring at the instant, and refuse a projection
expiring at it, on a resource without memberships too. SQLite tests refuse case-variant tenant,
subject and resource keys against real `COLLATE NOCASE` columns. A deployment still owns its
identity projection writer's completeness.

## Outcomes

```ts
type Decision = {
	kind: "decision";
	allowed: boolean; // true iff code is ALLOWED
	code: "ALLOWED" | "EXPLICIT_DENY" | "NOT_GRANTED";
	policy: { modelId: string; policyGeneration: string; digest: string };
	consistency: { kind: "captured_inputs"; observedAtMs: number; evaluatedAtMs: number };
};
type NoDecision = { kind: "no_decision"; error: ErrorCode };
```

Completed single decisions, denies included, are 200. A preflight-valid batch is 200 with one
result per item in input order; its item errors are only `subject_or_resource_unavailable`,
`authority_unavailable`, `authority_invalid`, `scope_busy`, `deadline_exceeded` and `internal_fault`.
Authentication, preflight, admission, configuration, clock and global-deadline failures are whole
envelope no-decisions. A no-decision never has `allowed`, a Core code or a denial message.

| Status | Errors |
| --- | --- |
| 404 | `route_not_found` |
| 405 | `method_not_allowed` |
| 401 | `unauthenticated` |
| 403 | `forbidden`, `subject_or_resource_unavailable` |
| 413 | `request_too_large` |
| 415 | `unsupported_media` |
| 400 | `malformed_input`, `unsupported_profile`, `unsupported_model`, `unsupported_freshness` |
| 429 | `scope_busy` |
| 503 | `service_busy`, `authentication_unavailable`, `authority_unavailable`, `authority_invalid`, `configuration_changed`, `clock_unavailable` |
| 504 | `deadline_exceeded` |
| 500 | `internal_fault` |

Core's `INVALID_REQUEST`, `INVALID_SUBJECT`, `INVALID_ASSIGNMENT`, `UNKNOWN_ROLE` and
`RESOURCE_MISMATCH` are `authority_invalid`, because the public request already passed preflight.
A Core throw, an `onInternalError` notification (which overrides any returned code) or an
inconsistent `allowed`/`code` pair is `internal_fault`.

`requestId` is 16 bytes from `randomBytes`, as 32 lowercase hex digits, in the body and
`X-Request-Id`. If it cannot be generated, the response is 500 `{ "kind": "no_decision", "error":
"internal_fault" }` without a request id: the single documented exception. A client disconnect is
answered with 504 `deadline_exceeded` and never succeeds afterwards; `close()` answers active work
with 503 `service_busy`. Responses never contain reasons, stacks, policies, facts, assignments,
matched roles or `sourceRevision`.

`onDiagnostic` receives `{ requestId, error, category, profileId? }` for each no-decision (with an
empty `requestId` only when none could be generated). It carries no credentials or facts, and a
throw or rejection from it is contained. There is no remote logging sink.

`tests/fixtures/sdk-response-parser.ts` is an independent reference parser of these responses for
later SDKs. It refuses inconsistent `allowed`/`code`, unknown media types and codes, status/error
mismatches and unclosed objects; network and schema failures stay SDK errors, never denials.

## Clocks, deadlines and capacity

| Budget | Value |
| --- | --- |
| Single / batch body | 64 KiB / 256 KiB |
| Policy and authority document | 1 MiB each |
| Depth (root container is depth 1) | 32 |
| Values, containers included | 16384 per body, 65536 per document |
| Members per object, entries per array | 4096 (a batch is 1..100) |
| Decoded string or key | 16384 UTF-8 bytes |
| Body deadline (from entry, including authentication) | 2000 ms |
| Overall deadline single / batch | 2000 ms / 5000 ms |
| Authentication / each provider call | 500 ms / 1000 ms, clipped by the overall deadline |
| Credential verifications in flight per service instance | 64, abandoned ones included until they settle, then 503 `service_busy` |
| Concurrent authenticated requests per service instance | 32, no queue, then 503 `service_busy` |
| Concurrent requests / provider calls per scope, within that instance | 8 / 8, then `scope_busy` |
| Provider calls per batch at once | 4, started in input order |

These capacity gates belong to one `createDecisionService` instance. Two instances in one process
each have their own 64 / 32 and their own per-scope 8 / 8. A request takes an instance request
permit only after `verify()` authenticated it, so callers whose verification is slow, fails or never
settles occupy only the verification budget, never the capacity of authenticated work. A scope's gates persist across
`replaceRegistry` on the same instance.

Deadlines use only the configured monotonic clock; a watchdog re-reads it at least every 25 ms and
never falls back to wall time. A monotonic reading that is not finite, negative, or below an earlier
one is 503 `clock_unavailable`, as is a wall reading that is not a nonnegative safe integer or goes
backwards within a request. Each admitted request reads a wall anchor at entry, before any
asynchronous work, and reads the wall clock again after authentication, after the body, at
freshness validation, right after Core and at the final guard; any reading below an earlier one of
the same request is `clock_unavailable`, also for a batch. The anchor is per request: the wall
clock may be stepped between requests. Freshness uses the wall clock: `observedAtMs <= now` and
`now - observedAtMs <= maxFactAgeMs`, both at validation and at response. `evaluatedAtMs` is read
immediately after Core. Accuracy between the source's clock and the service's is a deployment
requirement; there is no causal-consistency guarantee and no batch snapshot.

A timeout answers with a no-decision while an uncooperative callback may still run. The permits it
actually occupies (instance request, scope request, scope provider and its batch slot) stay held
until it settles; late results are discarded. Once abandoned callbacks hold every slot, that scope
or the service instance fails closed. An abandoned `verify()` keeps its slot in the separate
verification budget, never an instance request permit.

## Server / sidecar

`@rolebook/decision-service/server` wraps a service in a hardened HTTP/1.1 listener (TLS optional).

```ts
import { createDecisionServer } from "@rolebook/decision-service/server";

const server = createDecisionServer({ service, tls: { key, cert, ca, requestCert: true } });
await server.listen({ port: 8443, host: "0.0.0.0" });
process.once("SIGTERM", () => void server.close());
```

- Raw hardening before a `Request` exists: a target with `%`, a query or fragment, `//`, a dot
  segment or a non-path character is 404; a repeated `Authorization` (401), `Content-Type` or
  `Content-Encoding` (415), `Content-Length` or `Host` (400) is refused; `Transfer-Encoding` must
  be absent or one `chunked`. Refusals use the v1 shape with a request ID.
- `x-forwarded-*`, `forwarded`, `x-real-ip`, `x-client-cert*`, `ssl-client-*`, `x-ssl-client*`
  and `x-client-verify` are always stripped. Behind a proxy that terminates mTLS, set
  `proxyClientCertificate: { header, trustedProxyAddresses, decode }`: only a TCP peer in that
  list may supply the certificate, through that one header.
- With `tls.requestCert`, `rejectUnauthorized` is forced on. The verified certificate is passed as
  `transport.peerCertificate`; it is never built from headers.
- Budgets (chosen, not measured): body 257 KiB counted on the wire (`maxBodyBytes`, 413), headers
  16 KiB, `headersTimeoutMs` 10 s, `requestDeadlineMs` 10 s (aborts the request's signal, as does a
  client disconnect: 504), keep-alive 5 s, `maxInFlight` 64 (then 503 `service_busy`). A request
  keeps its slot until its answer has left the socket or its connection closes. A client that has
  not read an answer within `requestDeadlineMs` has its connection destroyed; the time starts when
  the answer is written and every earlier answer on the connection has been sent. One connection
  may have at most a quarter of `maxInFlight` requests unanswered, between 2 and 8 (8 by default); a
  pipelined request past that is 503 `service_busy` with `Connection: close`. At most 128 header
  fields: Node's own field-count cut, which silently drops fields past it, is disabled, and
  the count is checked before the duplicate and proxy-field checks, so more is 431 with
  `Connection: close` rather than a truncated header list.
- `GET /healthz` is 200 while the process serves; `GET /readyz` is 200 only while listening, not
  draining and an optional `readiness()` resolves `true`. Concurrent `/readyz` requests share one
  in-flight `readiness()` call; each waits at most `readinessTimeoutMs` (2 s) and is otherwise 503,
  as is every waiter when shutdown starts. `close()` waits, bounded by the same timeout, for a call
  still running. With `metrics: { prometheus: true }`, `GET /metrics` exposes
  `rolebook_decision_server_requests_total{route,status}`, an in-flight gauge, a duration
  histogram, `rolebook_decision_server_listener_errors_total` and the service telemetry counters.
- A socket or accept error on the listener after it started is counted in that metric and never
  crashes the process; the error's text is not recorded.
- `observe(event)` receives `{ route, status, durationMs }` only (status 0 when the client left),
  for an OpenTelemetry or other metrics bridge. It never sees credentials, headers, bodies or
  facts. Throws are contained.
- `close()` stops accepting, turns readiness off, closes idle connections, drains in-flight work
  for up to `drainTimeoutMs` (10 s), destroys what remains, then closes the service.
- A failed start (the container entry point) prints one stderr line naming an allowlisted code
  (`invalid_configuration`, a listen or file code such as `EADDRINUSE`, or `startup_failed`) and
  exits 1. It never echoes an error's message, which a configuration module could fill with
  secrets.

### Container

```bash
docker build -f packages/decision-service/Dockerfile -t rolebook-decision-service .
```

The image runs Node 24 as uid 65532 with a read-only-friendly `/app` and exposes 8443. Mount an
ESM module (configuration is code: verifiers and providers are code) at
`/app/config/decision-service.mjs` exporting `default { service, server? }`. Environment: `PORT`,
`HOST`, `ROLEBOOK_DECISION_SERVICE_CONFIG`, `ROLEBOOK_TLS_KEY_FILE`, `ROLEBOOK_TLS_CERT_FILE`,
`ROLEBOOK_TLS_CA_FILE` and `ROLEBOOK_TLS_CLIENT_CERT=require`. TLS files named in the environment
take precedence over the same fields of the module's `server.tls`. Its other fields stay: `ca`,
`requestCert` and `minVersion` apply unless the environment sets them, and the environment can
require client certificates but never drop the module's requirement. Requiring them without a CA
from either is a configuration error. It logs only startup and shutdown lines and drains
on SIGTERM/SIGINT. `runDecisionServer({ env })` is the same entry point for embedding.

The image's `HEALTHCHECK` probe applies the same precedence to find the listener the server
opened: it reads the environment and, unless TLS files and required client certificates are both
named there, imports the configuration module to read `server.tls`. It then sends `GET /healthz` over plain HTTP or TLS; when client
certificates are required it holds none, so a completed TCP connect is the signal. Because the
probe imports the module on every run, keep the module's import free of side effects beyond
building its configuration (open connections lazily, or accept that the short-lived probe process
opens and drops them).

CI builds the image and runs `tests/fixtures/container/container-smoke.sh` whenever this package,
its dependencies or `sdks/conformance` change: with the test-only configuration module in that
folder mounted read-only, it checks `/healthz`, `/readyz` and the container's health status, replays
the wire conformance corpus against the container's socket, and checks that the probe follows a
TLS and an mTLS listener configured only in the module.

## mTLS credential verifier

`@rolebook/decision-service/mtls` maps certificates the TLS stack already verified to identities.

```ts
import {
	createCompositeCredentialVerifier,
	createMtlsCredentialVerifier,
} from "@rolebook/decision-service/mtls";

const mtls = createMtlsCredentialVerifier({
	identities: [
		{ subjectAltName: "URI:spiffe://example.test/billing", credentialId: "cred-billing", actorId: "svc-billing" },
		{ fingerprint256: "<64 lowercase hex>", credentialId: "cred-pinned", actorId: "svc-pinned" },
	],
});
const credentialVerifier = createCompositeCredentialVerifier({ bearer: jwtVerifier, mtls });
```

Each identity sets exactly one matcher; identities are validated and frozen, and a repeated matcher
is refused. No certificate, a certificate outside its validity window, no match, or names matching
two identities is `null` (401). A fingerprint match wins over SAN matches. The verifier never reads
headers. The composite sends a request with `Authorization` to `bearer` (a bad header never falls
back to the certificate), a header-less request with a certificate to `mtls`, and anything else to
`null`. Errors propagate (503). Pair it with `transportAuth: "mtls"` or `"bearer_or_mtls"`. That
header-first order applies only under `"bearer_or_mtls"`: under `"mtls"` the service never passes
the header to the verifier, so every request routes to `mtls` and identity comes from the
certificate alone.

## JWKS credential verifier

`@rolebook/decision-service/jwks` exports `createJwksCredentialVerifier(options)`, a
`CredentialVerifier` for compact JWS access tokens. It uses WebCrypto and `fetch` only.

- `issuer` must equal `iss`; the token `aud` (string or array) must contain one of `audience`.
- Exactly one key source: `jwksUri` (https; plain http only for 127.0.0.1, [::1], localhost) or
  `keys: { keys: [...] }`. Options are validated and copied at construction; invalid is a `TypeError`.
- `algorithms` defaults to `RS256`, `ES256`, `EdDSA`; `none` and HMAC are never accepted. RS256
  needs an RSA key of at least 2048 bits, ES256 a P-256 key (64-byte raw signature), EdDSA an
  Ed25519 key. The `Ed25519` algorithm name is treated as `EdDSA`. A JWK's `alg`, `use` (`sig`) and
  `key_ops` (`verify`), when present, must agree; private or malformed keys are skipped.
- The header must have an allowed `alg`, `typ` absent or `JWT`/`at+jwt`, and no `crit`. A `kid` is
  required when more than one key matches the algorithm.
- `exp` is required: `now < exp*1000 + clockToleranceMs`; `nbf` and `iat`, when present, must be
  `<= now + clockToleranceMs`. Tolerance is 0..60000 ms (default 0). `now` for these claims is
  sampled after the key set is loaded and the signature verified, so a token that expires during a
  slow key fetch is refused; the reading taken at the start decides only key caching.
- Identity: `actorId` from `actorIdClaim` (default `sub`), `credentialId` from `credentialIdClaim`
  (default `azp`); each must be printable ASCII of 1..128.

Every token problem returns `null` (401). Key-source problems throw (503
`authentication_unavailable`): network failure, non-200, redirect, a non-JSON or oversize body
(`maxJwksBytes`, default 64 KiB, enforced while reading), a malformed set, no usable keys, more
than `maxKeys` (default 16) usable keys, an aborted request or an unusable `now()`.

Fetched keys are cached for `cacheTtlMs` (default 10 minutes). An unknown `kid` refetches at most
once per `minRefreshIntervalMs` (default 30 s). Both intervals also run on a monotonic clock, and a
wall clock stepped back ends them, so a clock correction never keeps a withdrawn key longer than
`cacheTtlMs`. Concurrent loads are shared. A load has its own limit of 5 seconds and does not stop
when the requests waiting for it do: a key server slower than the 500 ms authentication deadline
costs the first requests a 504, and later ones use the keys it returned. While a refetch for an
unknown `kid` runs, later requests with that `kid` see the cached keys and can get 401. Fetches use
`redirect: "error"`. Tokens are
limited to `maxTokenBytes` (default 8192) and never appear in errors.

## Decision clients and wire conformance

The Go, Python and Rust SDKs in `sdks/` include `Check` and `CheckBatch` clients for both routes.
They send the exact v1 envelope and return typed `Allowed`, `Denied`, `NoDecision` and
`Unavailable` outcomes; every transport failure, timeout, redirect or contract violation is
`Unavailable`, never a deny. Their `Enforce` helpers permit only `Allowed`. A remote `Allowed` is an
observation at the decision point: it never fences a later SQL write, so a protected write still
needs its own transactional check.

[`sdks/conformance/decision-service-v1.json`](../../sdks/conformance/README.md) is the versioned
wire corpus for `rolebook/decision-service/v1` and `rolebook/scalars-p1/v1`. All three SDKs replay
it in their test suites, and `tests/s14-wire-corpus.test.ts` checks that every recorded request is
admitted by this service (directly and through the sidecar listener over a socket), every locally
refused input is also refused here, and every recorded response classifies as stated under the
reference response parser.

## Not in v1

Credential-bound attested fact mode (a required later capability with its own schema, nonce and
request binding, expiry and path ownership), multiple model sets, causal or max-staleness queries,
authorized explanations, batch snapshot consistency, relation queries, full numeric profiles
(full binary64 range, exact int64/uint64, decimals) and protected writes.

## Development

```bash
bun run --cwd packages/decision-service verify
```

`verify` runs `typecheck`, `typecheck:tests`, `build` and `test:coverage`. It needs the built Core
(`bun run build` at the root) and the built `@rolebook/scalars-p1`; the Sharing authority
qualification tests also need the built `@rolebook/sharing`, `@rolebook/sharing-postgres` and
`@rolebook/sharing-sqlite`, whose real migrations create their tables. The cases that need a
PostgreSQL server skip unless `ROLEBOOK_POSTGRES_TEST_URL` is set.

An optional `decisionTelemetry` configuration accepts a host `sink`, `bufferSize`
(default 4,096), `maxInFlightSinks` (default 4), and `timeoutMs` (default 5,000).
Each admitted item records the final response outcome under the authenticated scope and
service actor. Delivery begins on a later macrotask. A full buffer drops the newest
event. A timed-out callback holds its concurrency slot until it settles. Read
`service.decisionTelemetryMetrics` for the buffer drop and sink error counts.
