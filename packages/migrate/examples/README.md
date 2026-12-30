# Applying a migration in an application-owned SQLite store

`sqlite-application.ts` is an executable application recipe. `@rolebook/migrate` remains
independent and has no database access. The caller supplies a Bun SQLite connection, authorizes
the operator and tenant, reviews a source export/plan and owns every write. The example uses
flat Core assignments, **not Sharing membership tables**.

Build Core and the migration package, then from `packages/migrate` run:

```bash
bun run typecheck:examples
bun run test:examples
```

The public entry point is `createMigrationApplication(db, tenantId, initialPolicy)`.
`inspect()` returns the review revision; `apply(source, reviewedPlan, expectedRevision)` commits
policy, assignment diff and receipt atomically. `rollbackAssignments(expectedRevision)` removes
only this tenant/import's rows and retains the imported policy. A changed source must be
replanned and reviewed. All writers must increment the head revision; after restore/recreation,
discard old approvals and re-review. `inspect()` is for review, not an authorization snapshot.

`STALE` means the destination changed. `SOURCE_CHANGED` means source and reviewed plan differ.
`CONFLICT` covers ownership/receipt/assignment inconsistency. `SHARED_POLICY` refuses replacing
a policy used by unrelated assignments: preserving rows alone does not preserve their grants.
Do not catch these errors and continue with partial writes. SQLite errors also abort the whole
transaction. Persisted source/receipt data remains application-private.

The small store supports one active import per tenant. It does not compose arbitrary policies,
restore a previous policy, infer Sharing owners, stream unbounded production data or switch
traffic. It loads destination rows to validate combined Core limits; a larger application needs
its own bounded/indexed implementation of the same obligations. Back up and review any real
migration before application. This example and its Bun SQLite driver are outside the published
package files and exports.

## From a roles table to live document access

`sqlite-documents.ts` adds a tenant-scoped legacy `roles` table and a document application.
`sqlite-documents.test.ts` runs the adoption from source rows through rollback as part of
`bun run --cwd packages/migrate verify`. An unknown role blocks the entire plan until the
operator resolves it. In one SQLite snapshot the test reviews the policy diff and compares
the legacy decisions with the planned Core decisions, including an editor under an explicit
embargo, a viewer attempting a write, an unassigned user, and a different document.
Commit rereads the source and checks the reviewed destination revision under a writer lock.

The Hono route reads the session tenant and user from an application-supplied authenticator.
The export worker checks the queued requester's current access before copying document data.
The protected update checks the authority revision, import receipt, write permission and
document version in the same immediate transaction. After assignment rollback a queued export
loses its authority, while a manual reader retains access to the edited document.

This recipe adopts a flat Core assignment store. Migrating to the Sharing schema is a separate
path that requires explicit owner mapping and a transactional import into the Sharing store.

## Importing into Sharing tables

`sqlite-sharing-import.ts` reviews a single tenant and resource type. Its companion test
reads the legacy membership table and a separately reviewed owner table, checks a hand-reviewed
allow/deny matrix and records a sample-specific false-allow acknowledgment. The run ID covers
the plan digest, ordered cases, observed legacy outcomes and review time. Reuse an acknowledgment
only when replaying that exact review. A change to any of those inputs requires a new review.

The operator's tenant import grant, approved digests, live configuration and expanded assignments
come from application tables inside the adapter's immediate transaction. The test verifies operator
audit attribution, receipt replay, a deny-lifting rollback and replay after removal.

From the repository root, build the recipe dependencies and run both recipe families:

```sh
bun run workspaces build --package @rolebook/migrate --package @rolebook/sharing-sqlite
bun run --cwd packages/migrate typecheck:examples
bun run --cwd packages/migrate test:examples
```
