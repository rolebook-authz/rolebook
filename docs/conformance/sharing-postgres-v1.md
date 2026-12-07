# ROLEBOOK-66 PostgreSQL document profile v1

> Historical v1 profile. The current conformance entry points report explicit v2
> profile IDs and add lifecycle/recovery checks; see [the v2 profile](./sharing-document-v2.md).
> Reproduce the v1 CLI from the source revision recorded in its original evidence.
> The v1 corpus and oracle remain unchanged and are still required by v2.

Preregistered before execution against source baseline
`9785c2f93ce1a5b589d59b6dbba82adc123cf114`. Profile ID:
`sharing-postgres-v1`. Decision corpus and oracle remain the existing
`documentWorkload` / `auditDocumentWorkload` from sharing-testkit. No expectations
are copied or relaxed. The old SQLite manifest's topology exclusions are not
PostgreSQL claims; this profile supplies its own supported/unmodeled inventory.

## Admission and semantics

Use a real PostgreSQL 18 server, local TCP, Bun 1.4.3, the pinned pg driver and
frozen lockfile. The runner checks the server version and restricted login role,
rejects all connection-URL query options and fragments (including host/socket,
port, and database overrides), creates a unique owned schema, and drops only that schema on completion/failure.
The fixture role may CONNECT and CREATE schemas in its dedicated disposable
database, but must not be superuser, create roles/databases, bypass RLS, inherit
roles, use public, create temporary tables, or access other databases. It must
have no role memberships. Setup DDL and trusted application writes use that same
role. This is fixture isolation, not a claim that callbacks are an SQL sandbox.

Modeled: complete local SQL identity projection; scoped RBAC; explicit deny
precedence; field grants; managed pre/post-state checks; the same 5 raw + 9
managed decisions; persisted title/visibility/version and receipt lookup;
callback count; identical-intent replay, conflicting payload, callback rollback;
exhaustive stable listing at sizes 1/2/100 against expected IDs and individual
checks of every seeded row. Protected writes use the production SERIALIZABLE
adapter and its fences; ordinary reads/listing use stable data without concurrent
writers. No global/remote identity freshness is implied. Authorization results
and protected write denial codes are modeled; invitation/HTTP disclosure is not.
The ordinary target table has no user triggers/generated columns; only the
adapter-maintained revision column is added by migrations.

Product-unsupported semantics relevant to these protected writes: external/network
identity resolution inside the transaction; arbitrary generated/trigger-driven
managed targets. Harness-unmodeled: groups/hierarchy, invitations, remote identity,
HTTP, concurrent revocation, expiry races, lost acknowledgements, recovery,
contention/retry rates, multi-resource batch, create/delete lifecycle, outbox and
dead-letter delivery. Those exclusions are not product incapability claims.
PostgreSQL itself is no longer unmodeled by this new profile.

Primary outcome: all canonical cases and stable listing checks pass with zero
oracle diagnostics. The injected false-allow control must fail with
FALSE_ALLOW:PW-NO-GRANT. Missing evidence or DB availability is never admission.
No benchmark is measured; no latency or throughput
claim follows. Any future timing profile requires a separate preregistration.

## Fixture and reproducible commands

Use a dedicated disposable PostgreSQL 18 cluster only. Match the accepted test
fixture collation with initdb `--locale=C.UTF-8 --lc-collate=C --encoding=UTF8`.
Keep credentials in an untracked mode-0600 environment file; never place them in
reports. The repository PostgreSQL README's restricted-role provisioning SQL is
the starting point. As the fixture administrator in the disposable cluster:

```sql
CREATE ROLE rolebook_contract LOGIN PASSWORD 'replace-with-ephemeral-secret'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template0 FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
REVOKE ALL ON DATABASE rolebook FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE rolebook TO rolebook_contract;
REVOKE TEMPORARY ON DATABASE rolebook FROM rolebook_contract;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM rolebook_contract;
```

Set ROLEBOOK_POSTGRES_TEST_URL to this restricted fixture connection; do not use
an application database. The runner does not bootstrap roles or alter grants.
From the repository root with Bun 1.4.3 on PATH:

```sh
bun install --offline --frozen-lockfile
bun run build
bun run build:packages
bun packages/sharing-postgres/conformance/document-workload.ts
bun packages/sharing-postgres/conformance/document-workload.ts --inject-false-allow
ROLEBOOK_REQUIRE_POSTGRES=1 bun run --cwd packages/sharing-postgres verify
bun run --cwd packages/sharing-testkit verify
```

CLI: missing URL or connection/setup failure exits 1 with admitted:false.
There is no CLI skip-success mode. In the test suite, the existing postgres-gate
warns and skips real tests when no URL exists; ROLEBOOK_REQUIRE_POSTGRES=1 makes
absence a hard failure. Optional skipped tests do not establish conformance.

Retain both CLI JSON reports, command exits, source commit/patch hashes, server
version/settings/collation and role-check metadata. Reports include oracle,
fixture, profile source and lock hashes; hashes of all core/sharing/PG production
sources and built core/sharing JavaScript used by the runner; host CPU/RAM/OS and driver version;
topology, deterministic dataset manifest and raw observations. They never print
the connection URL or password. The baseline field is profile provenance; record
any later integrated commit alongside the report. Actual fixture image digest,
port and disposal ownership belong in local setup metadata outside source.
