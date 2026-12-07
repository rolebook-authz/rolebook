# Document lifecycle and recovery profile v2

Preregistered before execution from a2650b656ebf2c0a86304968d6244ba237a91ae9.
The additive sharing-document-v2 profile retains every v1 decision, listing,
and history check through the unchanged v1 oracle. One shared collector and oracle
add five deletion cases: allow, no grant, deny precedence, field-only grant, and
rollback after business deletion when the final eligibility fence rejects.
Deletion is authorized through a distinct document:delete permission.

Each deletion fixture seeds owner, member, invitation and command-idempotency rows,
and sharing revision 7 over floor 0. Successful deletion removes all four live rows,
retains floor 7, and recreation advances it. Every stale operation records full persisted
outbox/dead-letter rows before and after; false returns with mutations fail admission.

Each case observes actual business row, live authority rows, protected receipt,
outbox event, deletion audit and revision floor. Recovery quarantines the single
committed deletion event, rejects obsolete delivery tokens, requeues once, rejects
the repeated quarantine token, claims the same event/payload at a newer generation,
acknowledges once, and verifies no further claim. Recreation changes incarnation;
old-intent replay returns the original receipt without deleting the replacement,
and a fresh key with the old incarnation is denied. No external sink is contacted;
this proves event retention/lease fencing, not exactly-once external delivery.

All three runners use this exact corpus: PostgreSQL18 with a restricted local role,
file-backed Bun SQLite, and file-backed libSQL. SQLite writer transactions are
IMMEDIATE; PostgreSQL protected operations are SERIALIZABLE. Identity is a complete
local SQL projection. No concurrent writers are introduced in the stable listing.
A controlled test-driver eligibility fence rejects after the rollback target is
absent, exercising rollback without modifying production code.

Admission requires zero diagnostics from both prior and new oracles. Negative
controls independently inject a surviving deleted row and acceptance of a stale
lease token, and a persisted stale-token mutation despite a false return; each must exit nonzero with its specific diagnostic. The original
false-allow control remains. Missing DB configuration is a CLI failure, never
admission; optional real-PG tests use the existing explicit skip/required gate.
Malformed/missing observations cannot pass. No benchmark or latency
claim is made. Same-tenant moves, operator history, creation, batch deletion,
concurrent revocation, expiry races and remote authority remain unmodeled.

Reproduction uses pinned Bun1.4.3, frozen dependencies, core and all package builds.
Run existing conformance entry points with `--driver=libsql` for file-backed libSQL
(the SQLite default is Bun). Negative modes: `--inject-false-allow`,
`--inject-delete-effect`, `--inject-stale-token`, `--inject-stale-effect`. Run full testkit, PostgreSQL and
SQLite verify gates without changing coverage thresholds. Preserve source/lock
hashes, database/runtime metadata and raw reports. PostgreSQL setup/isolation
requirements remain those in sharing-postgres-v1.md; the runner still rejects
connection URL overrides and privileged roles. Retain the actual tested source
commit and patch hashes separately from the immutable profile provenance.

## Versioned entry points

The existing CLI entry points now explicitly report v2 profile IDs; they do not label
v2 runs as v1. Historical v1 reports and the v1 corpus/oracle remain unchanged.
Reproduce v1 CLI behavior from its original revision, as recorded in its report.
The following commands run v2 from the repository root:

```sh
bun packages/sharing-sqlite/conformance/document-workload.ts --driver=bun
bun packages/sharing-sqlite/conformance/document-workload.ts --driver=libsql
bun packages/sharing-postgres/conformance/document-workload.ts
```

Append one negative-control flag per invocation. PostgreSQL requires the guarded
local `ROLEBOOK_POSTGRES_TEST_URL`. SQLite reports the engine version and PRAGMAs
queried through the selected executor, plus the actual driver/package version.
