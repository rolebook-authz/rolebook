# `@rolebook/sharing-postgres`

ORM-neutral PostgreSQL storage for `@rolebook/sharing`. It accepts a small parameterized SQL and transaction executor, so applications can use `pg`, Postgres.js, Kysely, Drizzle, or their own database boundary without importing an ORM here.

Each adapter is for exactly one concrete resource table. It never stores a polymorphic `(resource_type, resource_id)` relationship. `createResourceSharingMigrations()` creates separate owner, member, invitation, audit, idempotency, lifecycle, and revision-floor tables. The live state (owner, member, invitation, and idempotency rows) has a composite foreign key to the application resource’s `(tenant, id)` key that cascades deletes and restricts key changes (`ON DELETE CASCADE ON UPDATE RESTRICT`). `sharingTablePrefix` is required and globally unique per concrete descriptor, so two application tables that expose the same Rolebook resource type cannot share rollback targets accidentally.

```ts
const resource = {
  resourceType: "project",
  table: ["app", "project"],
  tenantColumn: "workspace_id",
  idColumn: "id",
  tenantSqlType: "uuid",
  resourceSqlType: "uuid",
  resourceVersionColumn: "version",
	  // Must be globally unique for this concrete application resource table.
  sharingTablePrefix: "project",
  resourceFromRow: projectRowToTrustedResource,
} as const;

const lockEligibleSubjects = createPostgresMembershipEligibilityFence({
  table: ["auth", "member"], // configure Better Auth's actual table and field mapping
  tenantColumn: "organization_id",
  subjectIdColumn: "user_id",
});
const lockInvitationRecipient = createPostgresEmailInvitationRecipientFence({
  membershipTable: ["auth", "member"],
  membershipTenantColumn: "organization_id",
  membershipSubjectIdColumn: "user_id",
  userTable: ["auth", "user"],
  userIdColumn: "id",
  userEmailColumn: "email",
  userEmailVerifiedColumn: "email_verified",
});
const adapter = createPostgresSharingAdapter({
  executor,
  resource,
  lockEligibleSubjects,
  lockInvitationRecipient,
});
const migration = createResourceSharingMigrations(resource);
```

Apply the generated steps with `applyPostgresMigrations()`, and re-execute the complete list on
every deploy or upgrade:

```ts
import { applyPostgresMigrations } from "@rolebook/sharing-postgres";

await applyPostgresMigrations(executor, migration);
```

It runs each step as its own transaction, so a step that has to lock a table holds that lock only
until the step commits, not until the whole list does. Each step starts with
`SET LOCAL lock_timeout` (`lockTimeoutMs`, 5 seconds by default): a step that cannot get its lock
in time, or deadlocks, rolls back whole and is retried after a backoff (`attempts`, 5 by default),
instead of queueing every later query on that table behind it. Any other error, or the last
failed attempt, throws `PostgresMigrationError` naming the step (`step`, `sqlState`, and the
driver error as `cause`); the steps before it stay committed. That is safe because every step
validates the existing schema before it changes anything and is idempotent, so the next run
resumes where this one stopped. Each step is sent as one parameterless `executor.query()` call,
which PostgreSQL runs as one implicit `READ COMMITTED` transaction, so the executor must send a
call without values as a simple query (node-postgres does; with postgres.js, use `unsafe()`); a
driver that prepares every call refuses the first step before anything changes. Run one migration
process at a time. An application that applies the steps with its own migration tool instead should
do the same: one transaction per step, each starting with `SET LOCAL lock_timeout`, at
`READ COMMITTED`, retried on a lock timeout. Applying the whole list in one transaction holds every
lock it takes until the end, and under `SERIALIZABLE` a backfill that waited for its lock reads a
snapshot from before the wait. Every generated step is idempotent, and the steps keep
stable names across releases while their SQL changes: tightened validation, column additions such
as the lifecycle `expected_sharing_revision` column, and foreign-key upgrades all arrive as new SQL
under existing names. A runner that records step names and skips the ones it has already applied
therefore misses those changes; either re-run all steps each time or key the recorded names by
package version.

### Schema and `search_path`

The application resource table is named by the descriptor and may be schema-qualified
(`table: ["app", "project"]`). The hierarchy control tables (tenant writer barrier, admission,
hierarchy, link, inventory, principal generations, descriptor registry and tenant-key codec header)
are the exception below: they are always schema-qualified by the descriptor's control profile
(`hierarchyControl: { schema, prefix? }`, or the schema of a qualified `table`) and are never
resolved through `search_path`; an unqualified `table` without `hierarchyControl` is refused. Every
other table the package owns is created and queried without a schema: the sharing tables (`<prefix>_rolebook_*` and `rolebook_sharing_descriptor_binding`), the
policy-store tables (unless `createPolicyStoreMigrations({ schema })` and
`createPolicyStoreRollbackMigrations({ schema })` qualify them), and the protected-write journal (`<journalPrefix>_receipt_v1`, `_outbox_v1`,
`_dead_v1`, `_actions_v1`). PostgreSQL resolves those names through each session's `search_path`
(after any temporary table of the same name). The migration role and every application role
must therefore resolve them to the same schema. If they do not, migrations create the tables in
one schema while the adapter reads another: a missing table fails, but a same-named table
elsewhere on the path (a stale install in `public`, a copy another role created, a temporary table) is
read and written as if it were the real one.

Set the `search_path` on the roles or the database (`ALTER ROLE ... SET search_path = ...`), not
per session, so pooled connections cannot drift, and keep the adapter-owned tables out of schemas
that other roles can create tables in. Then check it at startup, with the application's executor,
and after migrating, with the migration role's:

```ts
import { assertPostgresSharingSearchPath } from "@rolebook/sharing-postgres";

await assertPostgresSharingSearchPath(executor, {
  expectedSchema: "app_sharing", // where the migrations created the tables
  resources: [resource], // every descriptor
  policyStoreTablePrefix: "rolebook", // when a policy store is used
  journalPrefix: "app_authorization", // when protected writes are used
});
```

It sends one catalog query, resolving each table name exactly as an unqualified reference would on
that connection, and throws `PostgresSearchPathError` (`code: "SEARCH_PATH_MISMATCH"`) listing every
table that is missing or resolves to another schema, including one shadowed by a same-named table
earlier on the path or a temporary table. It checks only the connection it runs on, at that moment.

Re-running is cheap on a schema that is already up to date: every step that adds a column, sets a
default or `NOT NULL`, or creates an index first checks the catalog (which takes no table lock) and
runs its DDL only when something is missing. PostgreSQL takes a table's lock before it evaluates
`IF NOT EXISTS`, so without that check each deploy would take `ACCESS EXCLUSIVE` on the
application table, the sharing tables, and the policy-store tables, and hold it until the whole
migration transaction committed. When a step does have work to do (an upgrade), it still takes
that lock; adding a nullable column or one with a constant default holds it for milliseconds and
rewrites no rows, and with `applyPostgresMigrations()` the step commits, and releases it, right
after. The `tenantSqlType` and `resourceSqlType` must match the actual parent columns exactly. `resourceVersionColumn` must change whenever fields used by Rolebook authorization change. The generated `rolebook_sharing_revision` column is a separate compare-and-swap revision for sharing state.

Both SQL type options default to `text`; the only accepted explicit values are `text` and `uuid`.

The adapter reads the application table to build each snapshot and to check versions under lock,
and it cannot know which columns `resourceFromRow` and `resourceVersion` read, so by default those
reads use `SELECT *`. On a wide table, or one with large columns sharing never needs, list the
columns your callbacks read in `resourceColumns`:

```ts
const resource = {
  // ...the descriptor above
  resourceColumns: ["visibility", "archived_at"],
  resourceFromRow: (row) =>
    trustedResource({ type: "project", id: String(row.id) }, [], {
      visibility: row.visibility,
      archived: row.archived_at !== null,
    }),
} as const;
```

Application-table reads then select only the tenant, ID, `resourceVersionColumn`, and sharing
revision columns plus the listed ones, deduplicated; every other column is absent from the row the
callbacks receive, so a missing entry shows up as `undefined` rather than as an error. Every
selected name, listed or not, must be a single unqualified PostgreSQL identifier (no schema or table
prefix, no quotes); the adapter validates them when it is created, before any SQL runs, and reads
the list only then. The adapter double-quotes each name, so names are case-sensitive: list a column
created unquoted as `Title` as `title`. Only application-table reads are projected; the sharing-owned tables are
unaffected.

For authorization and accessible-resource reads, pass `requestingPrincipals` (the subject, then
its teams) to `readAccess()` or `readAccessBatch()`. PostgreSQL then restricts the member query to
the exact `(subject_type, subject_id)` pairs, joined from two parallel `unnest` arrays, before
membership rows are hydrated. The existing `(tenant_id, subject_type, subject_id, resource_id)`
indexes can serve each pair lookup, but the plan is PostgreSQL's choice: check `EXPLAIN` on your own
data before relying on index-only behaviour for users in many teams. `listCandidates()` matches owner and member rows the same way and returns
each resource once, in one cursor order, however many principals reach it. Omitting the optional
field preserves the full membership snapshot for management and other direct consumers.

The migration also adds a unique `(tenant, resource)` index to the application table because PostgreSQL requires the referenced composite key to be unique. Review that index name and any existing equivalent constraint before applying it to a large table.

Migration reruns validate existing sharing tables before reusing them: required column types and
nullability, primary keys, and the invitation recipient constraint must match the generated schema.
Missing lookup indexes are recreated, including indexes absent from older installations; existing
indexes with incompatible columns, uniqueness, B-tree operator classes, collation, or sort order
are rejected. A final check verifies the indexes after creation. The sharing revision column must
be `bigint NOT NULL` with a constant zero default: the generated `DEFAULT 0`, or an equivalent
spelling such as `DEFAULT 0::bigint` from an application-created column. Computed defaults are
rejected without being evaluated. Repair incompatible schema drift explicitly before retrying.

Recipient checks are first compared against the known deparsed form of the generated constraint,
which reads only the catalog and takes no table lock. Only when no constraint matches does the
migration parse the expected expression on the current server through a short-lived `NOT VALID`
check on the same table, so a pretty-printer this package does not know still verifies correctly.
That probe needs the same table ownership as the migration's other schema changes and no
temporary-table privileges. `ALTER TABLE` takes an `ACCESS EXCLUSIVE` lock, so the probe waits at
most five seconds for it (`lock_timeout`, restored afterwards) and fails with a clear message
instead of queueing behind long-running readers. Lifecycle fingerprint upgrades accept
a missing column or nullable `text`, backfill legacy rows, then require `text NOT NULL`; an existing
incompatible type is rejected before the backfill runs. The lifecycle `expected_sharing_revision`
column is upgraded the same way: a missing column is added as nullable `bigint`, an existing column
of another type or declared `NOT NULL` is rejected before any DDL runs, and records from before the
column existed keep `NULL`. The lifecycle seams read that column, so until the rerun has added it
they fail with a missing-column error rather than falling back to fingerprint-only replay.
The membership expiry columns, `expires_at` on the member table and `membership_expires_at` on the
invitation table, both nullable `timestamptz`, follow the same pattern. Fresh tables are created
with them. On an existing installation the first validation pass leaves them out, the
`existing-member-expiry-validation` and `existing-invitation-membership-expiry-validation` steps
reject a column of another type or one declared `NOT NULL` before any DDL runs, the
`membership-expiry-columns` step adds whichever is missing with `ADD COLUMN IF NOT EXISTS`, and the
final `schema-validation` step requires both. Rows written before the upgrade keep `NULL`: their
memberships stay permanent. Rollback drops the tables, columns included; it needs no extra step.
The audit incarnation identifier (see "Audit history") follows the same pattern. Fresh installs
and upgrades alike need PostgreSQL 13 or later for the built-in `gen_random_uuid()`. The
`existing-incarnation-validation` step rejects an existing owner `incarnation_id` that is not
`text`, or an audit `incarnation_id` that is not nullable `text`, before any DDL runs. The
`incarnation-columns` step adds the owner column (`ADD COLUMN IF NOT EXISTS`) with the volatile
default `gen_random_uuid()::text`, which gives every existing owner row its own identifier, fills
any `NULL` identifier, and requires the column `NOT NULL` with its default. In the run that adds
the audit column, and only then, it attributes the audit rows of each key with a live owner by the
lifecycle events of the time: a row is stamped with the owner's identifier only when it is at or
after the key's latest `resource.initialized` event and after its latest `resource.deleted` event
(a bound whose event the key lacks does not apply). So a resource deleted, or moved away, and
re-created before the upgrade does not show the earlier occupant's events; those rows, and rows of
keys with no owner, stay `NULL` and are never listed. Keying the attribution on the audit column's
absence means a rerun never hands unstamped rows to a later incarnation, while an install left
with the owner column but no audit column still attributes. The step creates
`<audit>_incarnation_idx`, and the final `schema-validation` step requires both columns and the
index.

History written before the upgrade is attributed by the lifecycle events of the time, so it has
their weaknesses: a re-creation before the upgrade at the same instant as the deletion leaves the
re-created resource's earliest events at that instant unstamped, events an instance with a skewed
clock wrote before the upgrade may be attributed to the wrong side of a boundary, and a key whose
earlier occupant moved in from another tenant before the upgrade shows that occupant's history
written under this key. Events written after the upgrade are stamped exactly.

The upgrade step rewrites the owner table (the volatile default) and the audit table (the new
column and its backfill) under `ACCESS EXCLUSIVE` locks in one step's transaction, and builds the new
index: measured at about 10 seconds for 20,000 owner rows and 400,000 audit rows on PGlite. Plan a
maintenance window for it on a large installation; sharing reads and writes of that resource type
wait for it.

During a rolling upgrade an instance still on an earlier release writes owner rows without naming
the column, and the default stamps them; its audit rows carry no identifier, so those events are
not listed. An older instance performing a cross-tenant move re-inserts the owner row at the
destination without the identifier, so the default mints a new one and the resource's history from
before the move is orphaned (still stored, never listed). A code rollback keeps working against
the upgraded schema for the same reasons, with the same effects. After a default rollback (which
keeps audit history) and a re-migration, the recreated owner rows get new identifiers, so retained
history is not listed for them.

Candidate cursors remain adapter-owned, tenant-scoped, and ordered by the concrete resource ID.
Before querying, the adapter validates a supplied cursor for that ID column: `text` cursors must
be non-empty opaque IDs of at most 128 characters; `uuid` cursors accept PostgreSQL's documented
UUID input forms (case variants, optional braces, omitted hyphens, and hyphens after a four-hex
digit group). An invalid cursor throws `InvalidPostgresCursorError` with
`code: "INVALID_CURSOR"` before the SQL executor is called, rather than exposing a database cast
error. PostgreSQL normalizes UUID output to the standard form, which is what the adapter returns as
its next cursor.

Text IDs that cannot be represented as cursors are filtered in SQL before ordering and pagination,
including the lookahead row. Empty IDs and IDs longer than 128 JavaScript UTF-16 code units are
excluded, so an unsupported application row cannot block traversal of valid resources. Supplementary
Unicode characters count as two code units, matching the sharing layer's cursor validation. The
count is taken from each ID's UTF-8 form rather than from the server's `length()`, so it is exact
in every server encoding, including `SQL_ASCII` (where `length()` counts bytes) and `EUC_JIS_2004`
(where one stored character can be two code points), and it does not depend on
`standard_conforming_strings`. IDs within 128 bytes are accepted and IDs over 512 bytes rejected
without the exact count. This holds for candidate listing only: owner inventory and the internal audit
reader refuse a database whose `server_encoding` is not `UTF8`.
Returned database IDs are still validated defensively: an executor returning an unusable ID throws
`TypeError`. `InvalidPostgresCursorError` identifies invalid client input.

Tenant and resource IDs get the same check against their declared column types before any query,
fence, or callback: a `uuid` column accepts the UUID input forms above, and a `text` column any
string without a NUL character, which PostgreSQL text cannot hold. An ID its column rejects names no
row, so it reads as absent instead of surfacing a raw cast error (`22P02`) or encoding error
(`22021`): `readAccess()` and `readInvitation()` return `undefined`, `readAccessBatch()` leaves the ID
out (an invalid tenant returns `[]`), `readMutationIdempotency()` returns `missing`, `listCandidates()`
ignores such a hint and returns an empty exhausted page for an invalid tenant, `applyMutation()`
returns `not_found`, and initialization and both lifecycle methods return `not_found` without
calling the application callback.

A `uuid` column names one row through any of those input forms, and the adapter's direct seams
honour them all: `readAccess()` and `readAccessBatch()` identify and validate the row by its stored
ID and return the canonical lowercase hyphenated form as `resourceId` (and in the trusted resource
`resourceFromRow` builds from the row), whatever form was passed, and `applyMutation()` and the
lifecycle seams match the row the same way. The sharing module itself (`authorize()`, `execute()`,
`listAccessible()`) compares resource IDs exactly against what the caller passed, so applications
must hand it the canonical lowercase hyphenated form; other forms are honoured only by direct
adapter calls. The adapter also decides whether a move crosses tenants on that canonical form:
a move whose destination tenant is another spelling of the source tenant (upper-case, braces, no
hyphens) is a same-tenant move and keeps the resource's grants, instead of being taken for a
cross-tenant move, detaching them, and failing on the source row that never left.

`InvalidPostgresCursorError` extends `InvalidCursorError` from `@rolebook/sharing`, which in turn
extends `RangeError`. `listCandidates()` throws it before any query for a cursor its ID column
cannot hold. `listAccessible()` never forwards a client cursor as given: before resolving the
principal it throws the base `InvalidCursorError` for any cursor it did not seal for the same tenant,
actor, type, and action, and passes the adapter only positions the adapter issued.
One `instanceof InvalidCursorError` or `code === "INVALID_CURSOR"` check therefore handles every
malformed cursor, in production and against the in-memory adapter alike.

Teams never own a resource. `groupSubjectTypes` (default `["team"]`) names the group subject types:
initialization with a group owner returns `group_owner` before any write, and an ownership transfer
to one is rejected with `group_owner`. Keep `groupSubjectTypes` equal to the `teamType` given to
`withTeams()`. It is the first, cheaper layer; the second is the eligibility fence, which receives
`ownerCandidates` (the intended owner on initialization, the recipient of a transfer, a move's
retained owner) and, as `createPostgresTeamFences()` does, refuses any team listed there. A team therefore cannot
own a resource through a direct adapter call even when `groupSubjectTypes` is misconfigured, as
long as the team-aware fence is configured. Configure `lockEligibleSubjects` and
`revalidateAuthorizationFacts` with `createPostgresTeamFences()` from `@rolebook/teams/sql` when
teams are in use.

`revalidateAuthorizationFacts` runs in the mutation transaction, after the eligibility fence, and
its answer decides the mutation. `true` alone lets it proceed. `"conflict"` reports facts that
changed in a way the mutation must be authorized again for; `createPostgresTeamFences()` returns it
when the actor's team set differs from the one read at preflight, for example after a team join.
The adapter then rolls the transaction back with nothing written and returns `conflict`, and the
sharing module resolves the principal again and retries. Any other answer returns
`identity_ineligible`. The lifecycle methods do not call this fence.

Create the application resource and call `initializeResourceInTransaction(transaction, input)` to
create its sole owner in that same transaction. `initializeResource()` is a convenience for
already-existing resources and opens its own transaction; an ownerless resource remains
fail-closed by `readAccess`. Initialization locks and verifies both its actor and intended owner
through the configured eligibility fence before creating or inspecting ownership. Retrying with
the exact same owner returns `already_initialized`; requesting a different owner returns the
stable `owner_mismatch` result without changing ownership. An ineligible actor or owner returns
`identity_ineligible`. A key whose revision floor has reached the largest `bigint` (see
[revision floors](#upgrading-to-restricting-keys-and-revision-floors)) has no revision left to
start a new generation at: initialization throws `PostgresLifecycleConflictError` before it
writes the owner row, rather than committing an owner at a revision the earlier generation
already held. A transaction the adapter or `withLifecycleTransaction()` opened is marked
rollback-only, so the application row created alongside rolls back even if the error is caught;
in a transaction the application opened itself the error is the only signal, and nothing of the
initialization is left in it to commit. The caller-owned initializer accepts only a
`SerializablePostgresTransaction`. `ParameterizedSqlExecutor.transaction()` supplies one when
called with its required `{ isolationLevel: "serializable" }` option. If your application creates
the resource through an ORM transaction directly, explicitly begin that transaction at
`SERIALIZABLE` isolation and pass it through `asSerializablePostgresTransaction(transaction)`.
That assertion is a compile-time brand only: the adapter does not query a transaction the
application opened itself, so its isolation is the application's responsibility.

Every transaction the adapter opens itself (`withSerializableRetry()`,
`withSerializableTransaction()`, `withLifecycleTransaction()`, every mutation, read snapshot and
retention batch, and the outbox's `claimForInspection()`, `quarantine()` and `requeue()`)
verifies the live isolation level inside the
transaction before any other statement: it sends `SHOW transaction_isolation` and throws
`ConsistencyUnavailableError` with `reason: "unsupported_isolation"` (`code:
"CONSISTENCY_UNAVAILABLE"`), rolling back without running the unit of work and without retrying,
unless the answer is `serializable`. A custom executor or ORM wrapper that drops or ignores the
`isolationLevel` option therefore fails closed instead of running sharing mutations at
`READ COMMITTED`, where the revocation fence would silently stop fencing. `SHOW` is a utility
statement and does not take the transaction's snapshot, so the managed deletion and move paths
still take their table locks before the snapshot. `createPgExecutor()` already sends the same check
right after `BEGIN ISOLATION LEVEL SERIALIZABLE` on the same connection, so transactions on it are
not checked twice. A custom executor must answer `SHOW transaction_isolation` with one row whose
`transaction_isolation` column is the server's text.

All sharing mutations run at PostgreSQL `SERIALIZABLE` isolation, lock the tenant-scoped application
row and every required authoritative workspace-member row, compare exact decimal resource/sharing
revisions, persist an idempotency key plus logical-command fingerprint, and append an audit event
before committing. The eligibility fence is mandatory: configure it against Better Auth's real
membership table and columns, including any application field mappings. Every shipped fence
(membership, workspace-role facts, email recipients) matches identity rows in SQL and then
compares the columns it matched on, read back as the database's text (`::text`), with the
requested tenant, subject ID, membership ID, role, and address in JavaScript, exactly. SQL `=`
compares with the identity column's own type and collation: a `citext` column, a nondeterministic
(case-insensitive) collation, or a `uuid` or `integer` column also matches another spelling of a
value, so a membership reassigned from `bob` to the distinct subject `BOB` after preflight would
otherwise still satisfy the fence for `bob` and carry `bob`'s stale role fact. A row with another
spelling, a second matching row, a `NULL`, or a non-string value fails closed, so identity columns
must hold the canonical spelling the identity adapter reports (a `uuid` column its lowercase
hyphenated form, an `integer` column its plain decimal). Under `lower_trim` the server normalizes
the requested address as well, and the two normalized forms are compared. Email-bound invitation
acceptance additionally requires `lockInvitationRecipient`: it locks the current membership and
user email/verification rows in that same transaction. Its closed `lower_trim` normalization
matches the Better Auth adapter default; select `exact` only for an authoritative pre-normalized
email column. Without a database-local recipient fence, email invitations fail closed;
remote identity-provider API checks cannot be made atomic with this transaction, so issue
subject-bound invitations instead. Reusing a key for a different command fails as a conflict.
A mutation either commits completely or not at all: once a mutation has started writing, any
outcome other than `applied` (for example `not_found` when an update matches more than one drifted
row, or `conflict` when the closing revision compare-and-swap matches none, which it also does for
a resource without an owner row) is thrown inside the
transaction so it rolls back, then returned as the result. The one exception is a transfer to the
current owner, which commits only its idempotency record and returns `already_applied`. Revisions the
adapter writes are read back as text in SQL; a `bigint` a driver decoded to a JavaScript number past
`Number.MAX_SAFE_INTEGER` reads as absent, never as a rounded neighbour.
Serialization/deadlock SQLSTATEs (`40001`, `40P01`) retry only the idempotent unit of work.
The adapter's `serializableRetry` option (and the `withSerializableRetry()` /
`withSerializableTransaction()` options) sets `attempts` (default 3, including the first) and
pauses between attempts with the same capped, fully jittered backoff `@rolebook/sharing` uses for
revision conflicts: 0 to `min(50, 5 × 2^(retry − 1))` ms before each retry, never before the first
attempt or after the last. `backoffMs(retry)` replaces the schedule and must return 0 to 1000 ms
(0 retries immediately); `wait(milliseconds)` replaces the timer.

`resourceDeleted()` and `resourceMoved()` return `unsupported`. The adapter never mutates an application resource through a standalone call: only the branded lifecycle transaction seam may do so.

For application-owned deletes and moves, use `withLifecycleTransaction()` and the matching `...InTransaction()` method. The callback receives the exact retrying `SERIALIZABLE` transaction and must perform a conditional application mutation using the supplied pre-version. A move must set the supplied resulting resource version in that same statement. `requiredEligibleSubjects` is required for both operations; the adapter adds and deduplicates `actor`, locks every resulting source-tenant identity before invoking the callback, and returns `identity_ineligible` without calling it if any eligibility row is stale. A deletion also requires, before that fence, that the locked row is an initialized resource or a first generation: a row re-created under a key that holds a revision floor (an earlier generation lived there) and not yet initialized sits at the column-default revision with no owner, which is exactly what a deletion authorized against the never-mutated earlier generation expects, so such a deletion returns `conflict` instead of removing the replacement, under a fresh idempotency key as much as a reused one. A key with no floor row never held an initialized resource, so a first generation nobody initialized may still be deleted through the seam; that deletion records a floor, after which the key is protected like any other. Mutations and moves need no such check, since their owner-row compare-and-swap and owner lock already require an initialized resource. The adapter then verifies the post-move tenant/version and sole retained owner, or that a deletion left none of the resource's sharing rows under any tenant, increments the sharing revision, and records lifecycle idempotency and audit before the transaction commits. A lifecycle record is keyed by tenant, resource, operation, and idempotency key, and bound both to the command's fingerprint and to the sharing revision the command was authorized against (`expectedSharingRevision`). A retry with the same key, fingerprint, and revision returns `already_applied` without touching anything, even after the application has re-created the resource under the same ID and version; the same key and fingerprint authorized against that re-created resource conflicts instead of replaying as applied, because a re-created key never repeats a sharing revision (see the revision floor below), so the new generation's owner and grants stay live. Reusing the key for a different fingerprint conflicts as before. Records written before the revision was stored (`NULL` after the upgrade) replay by fingerprint alone only while the row the command removed is still absent from the source tenant; once a row exists under that key again (a re-created resource, or a same-tenant move, whose row stays) they conflict, because such a record cannot tell which generation a retry belongs to. After a lifecycle callback starts, a non-`applied` callback result or any failed postcondition throws `PostgresLifecycleConflictError`; the wrapper marks the transaction rollback-only even if a caller catches it. The same protection applies to exceptions thrown by the application callback or subsequent lifecycle work, including non-Error values. Retries replay the whole unit of work, so callbacks must not perform non-transactional external side effects.

The generated live-state foreign keys use `ON UPDATE RESTRICT`, so no `UPDATE` of an initialized resource's `(tenant, id)` outside the move seam can carry its owner, members, invitations, or idempotency records to another key: PostgreSQL refuses it with `23001`. (`NO ACTION` would still let a single statement hand the old key to another row.) A resource without sharing rows can still change key freely. A cross-tenant move re-keys sharing state explicitly instead. Before moving, the adapter locks and verifies the retained owner in the destination tenant. Before the callback runs it removes the source key's live sharing rows, so the application's `UPDATE` passes the restricting keys and nothing follows it; after the callback it re-attaches only the owner, with its original `created_at` and `created_by`, at the destination. Ordinary memberships, pending/consumed invitations, and sharing-mutation idempotency records are dropped; any the callback writes at the destination fail the move. This prevents old-tenant members or invitees from acquiring access in the new tenant. A move whose source row is already gone while the destination tenant holds the ID (the application changed the key before calling the seam) throws `PostgresLifecycleConflictError` and rolls back rather than returning `not_found`. Work performed after the transaction commits is explicitly outside this guarantee.

A deletion verifies that none of the resource's live sharing rows survive under any tenant. With the restricting keys the cascade is the only way rows leave the deleted key, so an index lookup on that key suffices. On an install whose keys still cascade updates (one that has not yet applied the upgrade below), a callback could re-key the row instead of deleting it and carry its sharing rows along, so the adapter also compares every tenant holding rows for that ID before and after the callback. That comparison scans the four live tables by ID; apply the upgrade to avoid it.

```ts
await adapter.withLifecycleTransaction((transaction) =>
  adapter.resourceMovedInTransaction(transaction, {
    fromTenantId: workspaceA,
    toTenantId: workspaceB,
    resourceId: projectId,
    expectedResourceVersion: project.version,
    expectedSharingRevision: project.rolebookSharingRevision,
    resultingResourceVersion: nextVersion,
    actor,
    requiredEligibleSubjects: [actor],
    idempotencyKey,
    idempotencyFingerprint,
    occurredAt: new Date(),
    moveResource: async (tx) => {
      const changed = await tx.query(
        `UPDATE app.project SET workspace_id = $3, version = $4
         WHERE workspace_id = $1 AND id = $2 AND version = $5`,
        [workspaceA, projectId, workspaceB, nextVersion, project.version],
      );
      return changed.rowCount === 1 ? "applied" : "conflict";
    },
  }),
);
```

Run `createResourceSharingMigrations()` through `applyPostgresMigrations()`, one transaction per step, in the generated order. It uses catalog metadata rather than FK names to upgrade legacy delete-only (`NO ACTION`) and update-cascading live FKs to `ON DELETE CASCADE ON UPDATE RESTRICT`, and retains a descriptor-prefix registry through rollback so retained audit history cannot be rebound to another concrete table. A default rollback followed by a migration for that exact descriptor is supported and preserves audit history; audit, lifecycle, or revision-floor residue without its exact pre-existing registry binding fails before application revision, index, or live-sharing-table DDL. `createResourceSharingRollbackMigrations()` produces ordered executable `DROP TABLE` statements for sharing-owned state. It retains audit history by default and never drops the application revision column or the application `(tenant, resource)` unique index. Freeze sharing writes, export owner/member/invitation/audit and lifecycle/idempotency/revision-floor data, restore the old store, and verify access-list parity before executing it. Passing `{ dropAudit: true }` is intentionally destructive; rollback cannot recreate application resource changes or raw invitation secrets.

### Upgrading to restricting keys and revision floors

Rerunning the migrations on an existing install drops and re-adds each live foreign key whose update
action is not `RESTRICT`, keeping its name. Re-adding validates every existing row while holding a
`SHARE ROW EXCLUSIVE` lock on the sharing table and the application table, so schedule it like any
foreign-key addition on large tables. After the upgrade, application code that changes the tenant or
ID of an initialized resource directly fails with `23001`: move it through
`resourceMovedInTransaction()`. If the installed adapter relies on cascading keys, pause moves
before migrating and resume them once the new adapter is deployed. The older move path fails
closed against restricting keys. Until the upgrade is installed, the post-delete survivor check can only
see rows that kept the deleted key: it compares the tenants holding rows for that resource ID
before and after the callback, so a deletion callback that changes the resource ID instead of
deleting the row (with or without the tenant) carries the grants to a key the check does not look
at and reports `applied`. That is not caught until the migration has been rerun and the
restricting keys refuse the update.

The adapter keeps the highest sharing revision each `(tenant, resource)` key has held in
`<prefix>_rolebook_revision_floor`. That table has no foreign key, so a row outlives a deletion, a
move, or a direct application `DELETE` such as a tenant-wide cascade. Every revision the adapter
writes lands above the key's floor and raises it. Initializing a resource under a key that held an
earlier resource therefore starts it one past every revision that resource held, and a mutation
authorized against the old resource conflicts instead of applying to the new one when the
application reuses the ID and version. Before that initialization the re-created row sits at the
column default with no owner, so the closing compare-and-swap of every mutation also requires an
owner row for the key: a request authorized against the deleted resource conflicts and rolls back
instead of granting access on the uninitialized row. A key that never held a resource still
starts at `0`, and each mutation still adds exactly one. The migration creates the table once and
backfills it from every initialized resource's current revision. Revisions of resources deleted
before the upgrade are unknown, so a stale request already in flight across the upgrade is not
covered. The table grows by one row per key ever initialized. Do not prune it: a pruned key can repeat old revisions. Grant
the adapter's database role the same `SELECT`, `INSERT`, and `UPDATE` privileges it has on the other
sharing tables. Rollback drops it like the lifecycle table. A floor at the largest `bigint`
(`9223372036854775807`) has no successor: a resource re-created under that key cannot be
initialized (initialization throws `PostgresLifecycleConflictError` and writes nothing, see
above), the uninitialized row accepts no mutation or lifecycle deletion authorized at the column
default, and the key is spent.

Invitation secrets are not stored by this adapter; it persists only the token digest supplied by `@rolebook/sharing`. Consumption is a single conditional update (`unconsumed`, `unrevoked`, matching digest, unexpired) followed by membership creation in the same transaction. Expiry uses `clock_timestamp()` at that update, so time spent awaiting identity checks or transaction locks cannot extend a token's validity. Deterministic tests may pass a `clock` option to the adapter; use the same clock for `createSharing()`.

### Time-limited memberships

A membership row with a non-null `expires_at` grants nothing once that instant is reached. Every
statement that compares a membership expiry takes `now` as
`COALESCE($n::timestamptz, clock_timestamp())`, with `$n` the adapter's `clock` option reading, or
`NULL` without one: the same rule as invitation expiry on acceptance, so without a `clock` the
database's wall clock decides, at the statement that compares. The module filters expired
memberships again with its own clock, so a membership grants only while both clocks consider it
live; for deterministic tests pass the same `clock` to the adapter and to `createSharing()`.

- `readAccess()` and `readAccessBatch()` return only rows with `expires_at IS NULL OR expires_at >
  now`, projected or not, and carry `expiresAt` on each membership that has one. A non-null value
  that does not decode fails the read closed like any other malformed row. `listCandidates()` may
  still list a resource reached only through an expired membership; the module confirms every
  candidate through `readAccessBatch()`, where it drops out. When the core passes `memberRoles`,
  `listCandidates()` keeps only member rows with one of those roles, and the tenant-wide path keeps
  only resources with an ownership row. These are pre-filters: the module still confirms every
  candidate through `readAccessBatch()`.
- `grantRole` and invitation acceptance insert with `ON CONFLICT ... DO UPDATE ... WHERE
  member.expires_at IS NOT NULL AND member.expires_at <= now`: an expired row is replaced (role,
  expiry, creation time, and creator), and a live row is left exactly as it is, which `grantRole`
  reports as `member_exists`. Acceptance writes the invitation's `membership_expires_at`, read
  back by the consuming `UPDATE ... RETURNING`.
- `changeRole` updates the stored row whether or not it has expired, which is how an expired
  member is reinstated: an absent expiry keeps the stored one, a date replaces it, and `null` clears
  it. `revokeMember` deletes expired rows too, so they can be cleaned up.
- The former owner's membership after an ownership transfer is permanent (`expires_at NULL`).

Upgrade and rollback: do not issue expiring grants or invitations until every instance runs this
version, because older code reads a row with `expires_at` set as a permanent membership. Before
rolling the code back, revoke or make permanent every expiring membership and invitation (clear
`expires_at` and `membership_expires_at`, or delete the rows); otherwise the older code grants them
past their expiry.

### Pending invitations

`listPendingInvitations()` returns the resource's invitations that are neither consumed nor revoked,
expired ones included (the module judges expiry with its clock), ordered by `created_at` then
`invitation_id`, as complete records with the token digest; the module strips the digest. It is
one statement, outside a transaction, served by the invitation primary key, that also reads the
key's live owner identifier. With `incarnationId` (the snapshot identifier the module passes) it
answers `undefined` when that is not the live owner's identifier or the key has no owner, so the
module denies instead of listing a resource created after the caller was authorized. Without one,
a key its columns reject, or a resource with no invitations, answers `[]`. One row that does not decode throws
`PostgresSharingRowError` (see below) rather than answering a partial or empty list, which would
hide invitations that can still be accepted.

### Mutation retry attribution

Apply all resource migrations before deploying new writers. The `<owner>:idempotency-actor`
step adds nullable `actor_digest text` without a default. Adding it takes an `ACCESS EXCLUSIVE`
lock and leaves existing rows untouched. Older writers can omit the column. New writers require
it and roll back the mutation if it is missing.

The digest covers the canonical tenant key and the actor's exact type and ID. It is an unkeyed
SHA-256 digest, so treat it as personal data. It shares the row's retention and has no effect on
command matching. This applies only to mutation retries. Lifecycle receipts are unchanged.
A legacy row's `NULL` means unknown. A pruned key can appear again for another actor, and a
transfer to the current owner writes a retry record without an audit event. Neither case permits
a reliable backfill from history.

### Permanent local user deletion

For a fixed-policy, flat catalog using `createPostgresLocalIdentityAdapter`, transfer ownership
first and commit the user's permanent disablement. A trusted server job can then call
`await erasePostgresLocalUser({ sharing, tenantId, userId })` before removing the identity row.
Supply all resource types in the original Sharing instance. The operation removes direct
memberships, sent, received and consumed invitations, and the user's mutation retries.
It pseudonymizes retained sharing references, including audit history, in the same transaction.
Unattributed retries block the entire operation. Never reactivate the ID. See
[scope, prerequisites and recovery](https://rolebook.dev/docs/sharing-postgres#erase-a-local-users-sharing-data)
for supported adapters and copies that need separate handling.

### Pruning settled records

`pruneSettledRecords()` implements the contract described in the `@rolebook/sharing` README. Each
record kind is deleted in its own retried `SERIALIZABLE` transaction, at most `limit` rows ordered
by `created_at`, so a concurrent mutation's idempotency check either sees a record or runs after it
is gone. Idempotency records are pruned by their `created_at`; invitations when `consumed_at`,
`revoked_at`, or `expires_at` is before the cutoff. The cutoff is read once per call from the
configured `clock`, or from `clock_timestamp()` when none is configured. A `scope.tenantId` the
tenant column cannot hold (for example a non-UUID for a `uuid` column) throws `RetentionError` with
`INVALID_SCOPE`.

The invitation delete filters on `consumed_at`, `revoked_at`, and `expires_at`, which no index
covers, so each batch scans the invitation table (all tenants for `allTenants`) and, under
`SERIALIZABLE`, can raise serialization retries in concurrent invitation writes. Run invitation
pruning off-peak on large tables. An all-tenants idempotency prune can use the `created_at` index
and a tenant-scoped one the `(tenant_id, created_at)` index, so a tenant's batch reads only that
tenant's records past the cutoff. The planner may still prefer a scan and sort, for example on a
small table or when the whole backlog fits one batch: check `EXPLAIN` on representative data if
batch time matters.

The migration step `<owner>:idempotency-created-at` adds `created_at timestamptz NOT NULL DEFAULT
now()` to the idempotency table, with the indexes `<prefix>_rolebook_idempotency_created_idx` on
`(created_at)` and `<prefix>_rolebook_idempotency_tenant_idx` on `(tenant_id, created_at)`, and
the final schema validation requires all three, and requires the column's `DEFAULT now()` or the
equivalent `DEFAULT CURRENT_TIMESTAMP`. Every run of the step keeps an equivalent default as it is
and repairs a missing or different one to `now()`. Existing rows take the migration instant (the database's transaction
time), so none becomes prunable before a full retention has passed, measured by the clock pruning
uses. Without a configured `clock` that is the database's clock too; a test `clock` set ahead of
the database makes migrated rows prunable that much sooner. Rows written while the default was
dropped or constant (an earlier operator change, not this package) keep whatever `created_at` they
got: the step does not rewrite them, so check them yourself before the first prune if that applies.
Adding the column rewrites no rows (`now()` is
evaluated once), but it takes an `ACCESS EXCLUSIVE` lock that the step's transaction holds while
the indexes are built, and the idempotency table is the largest sharing table on an install that has
never pruned it. Every sharing mutation waits for that lock. On a large table, either plan a
maintenance window or build the indexes first, outside any transaction block. Send each statement on
its own, but in one session, so `SET lock_timeout` still applies to the `ALTER TABLE`: sent as one
multi-statement string they run in one implicit transaction, where `CREATE INDEX CONCURRENTLY`
fails, and separate `psql` invocations each open a new session that has lost the `SET`. With
`psql`, repeated `-c` options do both:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "SET lock_timeout = '5s'" \
  -c 'ALTER TABLE "<prefix>_rolebook_idempotency" ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()' \
  -c 'RESET lock_timeout' \
  -c 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "<prefix>_rolebook_idempotency_created_idx" ON "<prefix>_rolebook_idempotency" (created_at)' \
  -c 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "<prefix>_rolebook_idempotency_tenant_idx" ON "<prefix>_rolebook_idempotency" (tenant_id, created_at)'
```

The same statements, for a client that sends one statement per call on one connection:

```sql
SET lock_timeout = '5s'; -- fail fast instead of queueing all sharing traffic behind a long transaction
ALTER TABLE "<prefix>_rolebook_idempotency"
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "<prefix>_rolebook_idempotency_created_idx"
  ON "<prefix>_rolebook_idempotency" (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "<prefix>_rolebook_idempotency_tenant_idx"
  ON "<prefix>_rolebook_idempotency" (tenant_id, created_at);
```

Quote the names as shown: `sharingTablePrefix` may contain uppercase letters, and the adapter
quotes every name it creates. Until both are valid btree indexes of exactly those columns, in
that order, pruning idempotency records throws `RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`) rather than
scanning the whole table on every batch. That includes the default call with only `scope` and
`limit`, which prunes nothing, invitations included, until then; to prune invitations meanwhile,
call with `kinds: ["invitations"]` and an `invitationRetentionMs`. Pruning idempotency records also
throws it when the `created_at` default is anything but the insert time (`now()`, or its
equivalent `CURRENT_TIMESTAMP`, which the checks accept too), because a constant default would
stamp new records as already old. It likewise throws it when `created_at` is not `timestamp with
time zone`: a `timestamp without time zone` holds a session-local wall time, so the cutoff
comparison can delete a record younger than the retention. Repair that type drift explicitly
first; a migration rerun rejects it rather than converting the column.

The column must be exactly that: a volatile default (`clock_timestamp()`) rewrites the table, and a
nullable column fails the step's validation. The step accepts existing valid indexes of those
shapes. A `CREATE INDEX CONCURRENTLY` that fails leaves an `INVALID` index, which `IF NOT EXISTS`
then skips and the step refuses. Drop it without blocking writes, then build it again (shown for
`created_idx`; the same for `tenant_idx` with its columns):

```sql
DROP INDEX CONCURRENTLY IF EXISTS "<prefix>_rolebook_idempotency_created_idx";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "<prefix>_rolebook_idempotency_created_idx"
  ON "<prefix>_rolebook_idempotency" (created_at);
```

A plain `DROP INDEX` takes an `ACCESS EXCLUSIVE` lock on the idempotency table and, queued behind a
long transaction, stalls every sharing write. Run these two statements separately too.

Without a configured `clock`, an idempotency insert leaves `created_at` to the column default.
With a `clock` (deterministic tests), the insert names the column. Both paths require `actor_digest`. Pruning idempotency records on a schema without the column throws
`RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`) before deleting anything. That error extends
`Error`, not `RangeError`: it reports a database that needs its migrations, not a bad request.

#### Recovering rows stamped by a known wrong constant default

Rows written while the default was dropped or constant keep whatever `created_at` they got; the
migration repairs the default, not those rows. If operator evidence shows a known wrong constant
default stamped a cohort, recover deliberately:

1. Pause every call that prunes idempotency records. (Invitation-only calls are unaffected.)
2. Restore the schema and default by re-running the complete migration list through the current
   helper, `await applyPostgresMigrations(executor, migration)`, which runs each step in its own
   transaction under its `lock_timeout`. This repairs a missing or different default to `now()`
   (keeping `now()`/`CURRENT_TIMESTAMP`) without rewriting the rows it already stamped. If the
   column's type has also drifted from `timestamp with time zone`, the rerun rejects it instead:
   repair the type explicitly first, then rerun.
3. Identify the affected cohort from operator evidence — when the wrong default was in place, and
   which records it could have written — and export the candidate rows (full key, fingerprint,
   revision, `created_at`) before changing any of them. A cluster of rows equal to the known
   constant is candidate evidence, not proof of a row's origin, and the stored timestamp alone
   cannot tell when a row was actually inserted, so confirm each record explicitly and never run a
   broad update over unconfirmed candidates. Do not reconstruct insertion times from audit
   `occurred_at`: it is the application clock, not the database commit time, some writes have no
   audit row, and idempotency keys can be reused.
4. For each explicitly confirmed record, choose a trusted recovery instant as a policy decision
   and apply it one record at a time. Take that instant at recovery time from the same clock
   pruning uses: the database clock (`clock_timestamp()`) when no adapter `clock` is configured,
   or that configured `clock` when one is. Do not infer the record's original write time from
   audit values and use that instead (see step 3). Setting the instant to that recovery time
   gives a record stamped in the past a full retention from recovery, measured by the clock that
   will actually prune it; a corrupt stamp in the future is different — moving it back to the
   present makes it prunable earlier than the stored stamp would have, so never treat a reset as
   universally unable to accelerate pruning. The `GREATEST` guard below keeps any later stored
   timestamp instead of moving it back.
5. Verify the `RETURNING` row and the restored default. Keep idempotency pruning disabled for
   every scope that might still contain unresolved candidates: pruning is scoped by tenant (or
   all tenants), not by individual unconfirmed row IDs, so those rows cannot be excluded from a
   resumed run, and resuming for such a scope while they still carry the bad old constant makes
   them immediately prunable now that the default is fixed. Resume pruning for a scope only
   after every candidate record in that scope is resolved; a scope independently confirmed to
   hold no unresolved candidates may resume without waiting for other scopes.

In one `psql` session, set the variables for one confirmed record (each is compared directly with
the typed key column, so this works for both `text` and `uuid` keys). Run the `UPDATE`, check that
`RETURNING` shows exactly that one row and timestamp, and only then run `COMMIT` yourself; if it
shows anything else, run `ROLLBACK` instead:

```sql
\set tenant_id '<confirmed tenant id>'
\set resource_id '<confirmed resource id>'
\set idempotency_key '<confirmed idempotency key>'
\set known_bad_created_at '<known wrong constant, e.g. 2000-01-01T00:00:00Z>'
\set recovery_instant '<trusted recovery instant chosen in step 4>'

BEGIN;
UPDATE "<prefix>_rolebook_idempotency"
SET created_at = GREATEST(created_at, :'recovery_instant'::timestamptz)
WHERE tenant_id = :'tenant_id'
  AND resource_id = :'resource_id'
  AND idempotency_key = :'idempotency_key'
  AND created_at = :'known_bad_created_at'::timestamptz
RETURNING tenant_id, resource_id, idempotency_key, created_at;
-- Verify the one returned row here, then run COMMIT or ROLLBACK as described above.
```

### Audit history

`listAuditEvents()` pages the resource's audit rows newest first by `(occurred_at, event_id)`
descending, a total order because `(tenant_id, resource_id, event_id)` is the primary key.
`event_id` is ordered and compared with `COLLATE "C"`, whatever the column's or the database's
collation: the byte order of its UTF-8 encoding, which equals the UTF-16 code-unit order the module
and the other adapters use except between characters in U+E000..U+FFFF and supplementary-plane
characters (UTF-8 sorts the former first, UTF-16 the latter).

Audit rows outlive the resource, so the read lists only the key's current incarnation. Every
initialization mints an incarnation identifier (`gen_random_uuid()::text`) on the owner row's
`incarnation_id`; an ownership transfer keeps it, and a move carries it with the owner row to the
destination key. Every audit row is stamped with the identifier of the owner row live in the
writing transaction: mutations and `resource.initialized` read it from the owner row in the
`INSERT` itself, `resource.deleted` carries the identifier of the owner row it removes (read before
the application callback runs), and `resource.moved` carries the moved owner's identifier under the
source key. The read lists only rows whose `incarnation_id` equals the identifier on the key's live
owner row, so a resource deleted and re-created under the same ID, moved away and re-created, or
replaced by a resource moved in over an earlier occupant never shows the earlier resource's actors,
grantees, or invitation IDs. Times play no part: events at the same instant as a deletion, and
events written by an instance whose clock is skewed, list with the incarnation they were written
in. A key with no owner row lists nothing: a request without a cursor answers an empty exhausted
page, and one with a cursor is refused. `readAccess()` and `readAccessBatch()` return the owner's
identifier as `incarnationId` on every snapshot, and the module passes it back: when it is not the
live owner's identifier, or the key has no owner, the read answers `undefined` and the module
denies, so a deletion and re-creation between authorization and listing never shows the new
resource's events to the old resource's inspector. A cursor into another incarnation than the live
one is still refused. The owner lookup, the cursor's anchor check, and the page are one statement,
so they read one snapshot whatever the executor's isolation level. The live identifier is a scalar
subquery and a cursor adds the range bound `occurred_at <= $3` in front of the exact keyset
predicate, so the `(tenant_id, resource_id, incarnation_id, occurred_at DESC)` index bounds the scan
to one page (the older `(tenant_id, resource_id, occurred_at DESC)` index stays for drainers). It reads
`limit + 1` rows to learn whether another page follows. The cursor is the JSON pair
`[occurred_at, event_id]` of the page's last row, with `occurred_at` rendered by `to_char` in UTC
at full microsecond precision (`2026-01-01T00:00:00.000500Z`). That keeps it exact where a
JavaScript `Date` is not (two rows a microsecond apart page correctly), and, unlike
`occurred_at::text`, it reads the same under any session `TimeZone` or `DateStyle`. The next page
continues at `occurred_at <= $3 AND (occurred_at < $3 OR (occurred_at = $3 AND event_id COLLATE "C" < $4))`.

A `limit` outside `1..MAX_AUDIT_PAGE_LIMIT` throws `RangeError`. A cursor is opened strictly before
any query: it must be a non-empty string of at most `MAX_AUDIT_CURSOR_LENGTH` characters holding a
two-element JSON array of a valid UTC timestamp in that exact form and a non-empty event ID of at
most `MAX_AUDIT_EVENT_ID_LENGTH` (256) characters without a NUL character. It must also name an
event of this tenant and resource in the current incarnation, so a well-formed cursor issued for
another tenant or resource, or in another incarnation of this key, is refused rather than
read as a position here: a cursor dies with its anchor event, and the caller restarts from the
first page. Every refusal throws `InvalidPostgresAuditCursorError`, an `InvalidCursorError` with
`code: "INVALID_CURSOR"`. A key its columns reject has no owner: it answers `undefined` for an
`incarnationId`, otherwise an empty exhausted page (and refuses any cursor, which can name no event
there). The audit table has no resource type column, so each event
carries the descriptor's `resourceType`; `resource.initialized` events are included. Each event
carries the caller's `tenantId` and `resourceId` strings exactly as passed, not the row's: a `uuid`
column returns its canonical lowercase spelling, while the module requires the event to name the
tenant and resource it asked for, and the query's `WHERE` clause has already proved the two
spellings equal. `listPendingInvitations()` matches its key the same way.

An event ID on the read path is a non-empty string of at most `MAX_AUDIT_EVENT_ID_LENGTH` UTF-16
units, wider than an opaque ID so that longer lifecycle IDs written by earlier releases stay
readable. The deletion and move seams write `resource.deleted:<key>` and `resource.moved:<key>`
when that string is at most `MAX_OPAQUE_ID_LENGTH` (128) characters and passes
`validAuditEventId` (its JSON encoding fits a cursor), and otherwise
`resource.deleted:` or `resource.moved:` followed by the 64-character SHA-256 hex digest of the
idempotency key's UTF-8 bytes. The ID is deterministic, so a replay writes the same one, and IDs of
short keys are unchanged; the event's `idempotencyKey` still holds the full key. A key that is
itself 64 lowercase hex digits is digested too, so it can never produce the ID a long key's digest
produces. `appendAudit` refuses an event ID that fails `validAuditEventId` from
`@rolebook/sharing` (a string of 1 to `MAX_AUDIT_EVENT_ID_LENGTH` characters whose JSON encoding is
at most `MAX_AUDIT_CURSOR_LENGTH - 64` characters) with a `RangeError`, before the row is written,
so no direct adapter call can store a row the read path would refuse or could not page past. A
cross-tenant move also requires the destination owner row to carry the retained identifier, so a
callback that writes its own owner row there fails the move.

Rows written by an earlier release with an event ID longer than `MAX_AUDIT_EVENT_ID_LENGTH` make
every page that contains them throw `PostgresSharingRowError`. The remedy is a one-off rewrite of
such IDs to the digest form (run it per audit table; it keeps the full key in `idempotency_key`):

```sql
UPDATE project_rolebook_audit
SET event_id = action || ':' || encode(sha256(convert_to(idempotency_key, 'UTF8')), 'hex')
WHERE action IN ('resource.deleted', 'resource.moved') AND octet_length(event_id) > 256;
```

A row of the invitation or audit table that does not decode (an action this package never writes,
an event ID over the bound, a missing column value), and an audit page that is not exhausted but
whose last row's position cannot be issued as a cursor of at most `MAX_AUDIT_CURSOR_LENGTH`
characters, throw `PostgresSharingRowError` with `table` (the unquoted sharing table name) and
`reason`. The two list reads never answer a short or empty result in their place, so
`describeAccess()` cannot report no pending invitations while one is still acceptable and
`auditHistory()` cannot silently stop early. `readAccess()` and `readAccessBatch()` keep failing
closed on a malformed row as before.

Rollback begins by checking the retained descriptor registry before any table is dropped. A
descriptor that reuses another table's prefix is rejected, as is missing registry provenance when
sharing tables remain. Exact-descriptor reruns and retained audit history remain supported.

The package runs the complete reusable sharing security contract against in-memory PGlite in
addition to SQL-recording unit tests. PGlite validates PostgreSQL syntax, constraints, exact bigint
revisions, transactional eligibility fencing, invitation concurrency, deletion, and access-list
behavior without coupling the runtime adapter to a driver.

## Strict listing pages

To join, sort and page application content by the complete set of authorized resource IDs, use
[`createPostgresAuthorizedKeyReader`](https://rolebook.dev/docs/sharing-postgres/authorized-keys).
Its callback runs on the same checked snapshot as the decisions. Scope your query to both
`tx.context.tenantId` and `tx.resourceIds` and keep rows private until the read resolves.
More than 2,000 candidates, including denials, raise `AuthorizedKeyLimitError` before the callback.
Pass `directMembershipOnly: true` to `reader.read` for a joined list. Only live direct memberships
on the target count toward that limit. Ownership alone does not qualify. Pass `resourceIds` to
check up to `MAX_AUTHORIZED_KEY_INPUT` (200) IDs before deduplication, with or without the direct
filter. Allowed IDs appear once in input order. Missing and denied IDs are both omitted.
Core evaluates the full policy in either mode, including team and ancestor denies.

Set `tenantSqlType: "uuid"` for a native UUID tenant key. Supply a canonical lowercase,
hyphenated tenant ID. A different spelling fails with `HIERARCHY_UNAVAILABLE`
(`profile_mismatch`) before identity resolution, including on flat tenants.

Set `resourceSqlType: "uuid"` for a native UUID resource key. Use a regular B-tree on
`(tenant_id, id)` for tenant-wide pagination and bind the authorized IDs in application SQL
with `id = ANY($2::uuid[])`. Both strict listings return canonical lowercase hyphenated IDs.
A noncanonical UUID from a custom parser invalidates the page, including the lookahead row.
Text columns keep their own ordering. Named authorized queries still require text keys.

`listAccess()` and `listAccessible()` read every page inside one checked `SERIALIZABLE READ ONLY`
transaction on the `createPgExecutor` pool (see `@rolebook/sharing`, "One consistent snapshot per
page"). In order, inside that transaction: `evaluatedAt` = `transaction_timestamp()` truncated to
milliseconds; the actor's identity; the adapter's own eligibility evidence; the versioned policy
state; the candidate and hydration reads; and a seal statement that reads `clock_timestamp()` once and
compares, in SQL at microsecond precision, every identity and eligibility expiry and the expiry of
every live membership projected for the requesting principals on every examined resource.

```ts
const local = createPostgresLocalIdentityAdapter({
  executor,
  table: "identity_projection",
  tenantId: "app-production", // server configuration
});
const identity = local.source; // pass this exact object to createSharing
const adapter = createPostgresSharingAdapter({ ...local.adapterOptions, resource });
```

For [local accounts](https://rolebook.dev/docs/sharing-postgres#local-accounts), authenticate the actor
on the server. Subject invitations match only an eligible account with the same tenant, type and ID.
A service and a person can share an ID. Email recipients never match. The app owns the complete
projection row, advances its revision on every authority change and stores the earliest fact expiry.
Eligibility grants no implicit role. Use `local.projection` for membership transactions.

- **Capability.** Use the checked `createPgExecutor` pool and choose text or native UUID
  independently for each key. Use the default `"text"` descriptor for `text` or `varchar`. Any
  other executor (PGlite, a custom executor) answers `capability_missing`. The page reads its clocks
  as `timestamptz` values, which the pool must decode as finite `Date` objects, as node-postgres does
  by default. A pool whose `timestamptz` type parser returns anything else (a string, say) makes
  every page `snapshot_unavailable`.
- **Identity.** `pageIdentity` (`PostgresPageIdentity`) names the exact identity adapter object the
  sharing instance uses and the complete local projection it answers from; supplying it attests
  that the identity answers from exactly that projection. Otherwise the identity must offer
  bracketed `resolvePagePrincipal` evidence, or pages answer `identity_evidence_missing`.
- **Eligibility.** `lockEligibleSubjects` locks `FOR SHARE`, which a read-only transaction cannot,
  so strict pages read its evidence (`PostgresEligibilityReader`, answering
  `PostgresEligibilityEvidence { eligible, expiryDependencies }` at `evaluatedAt`).
  `createPostgresMembershipEligibilityFence()` and `createPostgresLocalIdentityProjection()` carry
  their own; for a custom or wrapped fence pass `readEligibleSubjects` answering for the same
  authority (the projection exports `readEligibleSubjects` to wrap the same way), or strict pages
  answer `identity_evidence_missing`. Ordinary reads and mutations keep using `lockEligibleSubjects`.
- **Policy.** A versioned instance must use `createPostgresPolicyStore()` on the same executor; a
  store on another executor or a decorated store is `policy_evidence_missing`.
- **Time.** The adapter `clock` option never applies to strict pages.
- **Cost.** One pooled connection per page attempt, held for the page. Measured worst case (2,000
  denied candidates, PostgreSQL 18.6, Apple M1 Max, see
  `docs/measurements/access-page-consistency-2026-11.md`): 119 statements (59 `set_config`) at limit 1 and
  95 at limit 100; typically 0.1–0.15 s, at most 1.33 s observed. `bun run bench:strict-page` reproduces it with
  `ROLEBOOK_POSTGRES_TEST_URL` set. An application row with no ownership row (never initialized) is
  never a candidate.
- **Sparse visibility.** With a tenant-wide conditional grant, the position of public projects
  affects how many calls precede the first match. In a 10,000-project benchmark with 1% public,
  the first match appeared on call one with shuffled IDs and call five with public IDs at the end.
  Run `bun run bench:visibility 5 20 10000` with `ROLEBOOK_POSTGRES_TEST_URL` set to a test database.
  See the [measurements and reproduction steps](../../docs/measurements/visibility-scan-2026-12.md).

## Migration and pagination regression coverage

The regression cases live alongside the implementation and run in the required package checks:

| Behavior | Regression suite |
| --- | --- |
| Missing legacy indexes are recreated; incompatible indexes, revision defaults, and lifecycle columns are rejected | [Complete migration reruns](tests/migration-regression.integration.test.ts) |
| On an up-to-date schema no resource-sharing or policy-store step takes a lock that blocks application reads or writes; an upgrade still adds a dropped column, index, `NOT NULL`, and default | [Migration locks](tests/migration-locks.integration.test.ts) |
| `applyPostgresMigrations()` sends each step once as its own parameterless call with `SET LOCAL lock_timeout`, retries lock timeouts, deadlocks and serialization failures with backoff, names the failing step, and refuses invalid options; it installs and re-runs both lists on PGlite | [Migration runner](tests/migrate.test.ts), [Migration locks](tests/migration-locks.integration.test.ts) |
| While the runner retries a step on a busy table, the table an earlier step upgraded is already unlocked; a step whose table stays busy fails after its bounded attempts with the earlier steps committed, and the next run resumes | [Real PostgreSQL concurrency](tests/postgres.concurrency.contract.test.ts) |
| Matching recipient checks avoid probes; successful fallback removes its probes and restores the caller's timeout before the transaction ends | [Complete migration reruns](tests/migration-regression.integration.test.ts) |
| A conflicting invitation-table reader causes the fallback to fail within its bounded wait | [Real PostgreSQL concurrency](tests/postgres.concurrency.contract.test.ts) |
| Every malformed live foreign-key shape is rejected without changing the existing catalog | [PGlite integration](tests/pglite.integration.test.ts) |
| UTF-8 and SQL_ASCII pagination filters invalid IDs before limits and lookahead, across tenant, owner, member, and hinted queries | [PGlite integration](tests/pglite.integration.test.ts) |
| UTF-16 counting handles supplementary characters and multi-code-point encoding mappings under either string-literal setting | [PGlite integration](tests/pglite.integration.test.ts) |
| Key changes outside the move seam are refused; a re-keying delete callback, a move after an early key change, and callback-written destination grants roll back, on restricting and still-cascading keys | [PGlite integration](tests/pglite.integration.test.ts) |
| Delete-only and update-cascading live keys upgrade to `ON UPDATE RESTRICT`; revision floors are backfilled once and drift-checked | [PGlite integration](tests/pglite.integration.test.ts) |
| A mutation stopped after a write rolls back; revisions are read as text under a lossy `bigint` decoder | [PGlite integration](tests/pglite.integration.test.ts) |
| A re-created resource never repeats a revision of a deleted or moved resource with the same key, and an uninitialized re-created row accepts no mutation | [PGlite integration](tests/pglite.integration.test.ts) |
| Malformed `uuid` and NUL-bearing `text` IDs read as absent on every entry point, before any query | [PGlite integration](tests/pglite.integration.test.ts) |
| A same-key lifecycle retry authorized against a re-created resource conflicts; a genuine retry, and a legacy record without a stored revision, replay as applied | [PGlite integration](tests/pglite.integration.test.ts) |
| A legacy lifecycle table gains `expected_sharing_revision` on rerun; an existing column of another type or `NOT NULL` is rejected before DDL | [Complete migration reruns](tests/migration-regression.integration.test.ts) |
| Legacy member and invitation tables gain their nullable expiry columns on rerun; an existing column of another type or `NOT NULL` is rejected before DDL, and the final check requires both | [Complete migration reruns](tests/migration-regression.integration.test.ts) |
| A legacy install gains owner and audit incarnation identifiers: history is attributed to the live owner once and only within its incarnation by the lifecycle events of the time (also from a partial install), earlier incarnations and dead keys stay `NULL` even after re-creation and rerun, incompatible columns are rejected before DDL, and the final check requires both columns and the index; reapplication after a rollback upgrades retained history without attributing it | [Complete migration reruns](tests/migration-regression.integration.test.ts), [Rollback](tests/migration-rollback.integration.test.ts) |
| Expired memberships drop out of every read and are replaced on grant and acceptance under the database clock; pending invitations are ordered and scoped; audit pages are exact to the microsecond, order tied IDs in the byte order of their UTF-8 encoding under any collation, list only the live owner's incarnation (delete and re-create at one instant, move away and re-create, move in over an earlier occupant, clock skew, ownership transfer), carry it in snapshots and answer `undefined` for a stale one, refuse a move that changes it, and malformed, foreign, or other-incarnation cursors are refused; event IDs are bounded at write time; malformed invitation and audit rows and unissuable cursors throw `PostgresSharingRowError`; long lifecycle keys get digest event IDs; list reads echo an uppercase uuid tenant and resource spelling | [PGlite grants and history](tests/pglite-grants-and-history.integration.test.ts) |
| `readAccess()` returns the canonical UUID for every input form, as the batch read does; a move between two spellings of one uuid tenant is a same-tenant move and keeps its grants | [PGlite integration](tests/pglite.integration.test.ts) |
| A legacy lifecycle record (no stored revision) replays only while its row is gone and conflicts once the resource is re-created, through the real migration | [PGlite integration](tests/pglite.integration.test.ts) |
| Serialization and deadlock SQLSTATEs wrapped as an error's `cause` (bounded, cycle-safe) are retried | [Adapter unit tests](tests/adapter.test.ts) |
| A deletion authorized against a deleted generation conflicts on the re-created row nobody has initialized, under a fresh key, with its callback uncalled; a never-initialized first generation still deletes | [PGlite integration](tests/pglite.integration.test.ts) |
| Initialization under a key whose revision floor is at the largest `bigint` throws and commits nothing, in the adapter's transaction, a swallowed lifecycle transaction, and an application-opened one | [PGlite integration](tests/pglite.integration.test.ts) |
| Fences compare matched identity rows as exact text: a `citext` membership reassigned to a case-confusable subject after preflight, and a recipient address under a case-insensitive collation, are refused | [PGlite integration](tests/pglite.integration.test.ts) |
| Fence rows with another spelling, another tenant, a duplicate, a joined user of another spelling, or a non-string value fail closed | [Adapter unit tests](tests/adapter.test.ts) |

PR validation records the tested commit and the complete check result. A timeout, skipped required
database suite, or partial run is not a passing verification result. Review findings are closed by
their implementation and regression coverage; any intentionally deferred item must remain explicit
in the PR with its reason and linked follow-up.

## Keeping the SQLite adapter in step

`@rolebook/sharing-sqlite` mirrors most of this package file for file (`protected-authority.ts`,
`mutation-journal.ts`, `managed-*.ts`, `mutations.ts`, `rows.ts`, `policy-store.ts` and others),
so a fix here usually needs the same fix there. [`ADAPTER_PARITY.md`](ADAPTER_PARITY.md) lists the
mirrored files and the known differences in their control flow.

## Real PostgreSQL concurrency contract

`packages/sharing-postgres/tests/postgres.concurrency.contract.test.ts` supplements PGlite with a
real-server contract. It uses `pg` as a development-only test driver; the adapter itself still
depends only on its small parameterized SQL executor seam. Each operation opens a separate physical
PostgreSQL connection and the suite uses transaction barriers plus `pg_locks` and `pg_stat_activity`
observation of a blocked `DELETE` to exercise real lock scheduling.

The suite runs in GitHub Actions against an ephemeral PostgreSQL service. Locally it is deliberately
skipped unless a dedicated disposable database is supplied:

```bash
ROLEBOOK_POSTGRES_TEST_URL=postgresql://rolebook_contract:replace-this@127.0.0.1:5432/rolebook \
  bun test packages/sharing-postgres/tests/postgres.concurrency.contract.test.ts
```

Use a dedicated disposable PostgreSQL cluster and a constrained login role. The suite asserts that
this role is not a superuser, cannot use or create objects in `public`, and has no database
privileges outside the target database. It needs only `CONNECT` and `CREATE` on the target database
so it can create and own its random per-test schemas:

```sql
CREATE ROLE rolebook_contract LOGIN PASSWORD 'replace-this' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
DO $$
DECLARE database_name name;
BEGIN
  FOR database_name IN SELECT datname::name FROM pg_database WHERE datname <> 'rolebook' LOOP
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', database_name);
  END LOOP;
END $$;
REVOKE ALL ON DATABASE rolebook FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE rolebook TO rolebook_contract;
REVOKE TEMPORARY ON DATABASE rolebook FROM rolebook_contract;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM rolebook_contract;
```

Every connection used after setup sets its `search_path` to its fresh `rb_contract_*` schema, so the
adapter's otherwise-unqualified sharing tables are created and queried there. Cleanup drops only that
exact schema with `CASCADE`. Do not point the variable at an application database. The contract covers
membership-delete fencing, ownership transfer, invitation revoke/consume races and replay, and
PostgreSQL serialization/deadlock retries.

The mapped-role fence suite (`tests/postgres-role-fence.integration.test.ts`) uses the same
`ROLEBOOK_POSTGRES_TEST_URL` confinement: it asserts the least-privilege role, creates a fresh
owned `rb_rf_*` schema, and drops only that schema. It does not connect as the bootstrap superuser.

## Policy store and fence

`createPolicyStoreMigrations()` and `createPolicyStoreRollbackMigrations()` add the policy-version,
activation, active-pointer, tenant-role, tenant-role revision, and policy-audit tables.
`policyStoreTables(tablePrefix)` names them; `policyStoreFamilyTables(tablePrefix)` lists those six
plus the policy header and catalog, all eight tables the store needs. The default prefix is
`rolebook`, which is independent of a resource's `sharingTablePrefix`. Apply them with `applyPostgresMigrations()` on every deploy,
as with the sharing migrations. The sharing idempotency table gains a nullable `policy_version` column in the same
upgrade pass, so a committed command can be replayed with the version it evaluated.

`createPostgresPolicyStore({ executor, schema, tablePrefix })` implements `PolicyStore`.
`createPostgresPolicyFence({ schema, tablePrefix })` returns the fence. Protected writes and authorized
queries require the store and fence to name the same explicit `schema` (a fence without one never
matches; equal prefixes in different schemas are different stores). Pass it as `fencePolicy` to
`createPostgresSharingAdapter`. An adapter built with `fencePolicy` reports
`policyFence: "enforced"` and rejects an `applyMutation` that omits `expectedPolicy`. The fence
runs inside the mutation transaction, after the resource-revision compare and before the sharing
write. `PolicyStoreRowError` is the row-decoding error; `@rolebook/sharing` recognizes it with
`isPolicyStoreRowError`. A tenant id must be a non-empty opaque id of at most
`MAX_OPAQUE_ID_LENGTH` (128) characters. The store refuses any other value with
`INVALID_TENANT` before it writes, and a stored tenant id that fails the same check is a row error.

The policy-store tables must be in the same database as the sharing tables, and
`createPostgresPolicyStore` and `createPostgresPolicyFence` must be given the same `tablePrefix`.
The fence issues its statements only through `input.executor`, the mutation's own transaction; it
holds no connection or executor of its own.

Before the first `publish` (and before the first custom-role `define`), every process that writes
sharing state must run adapters built with `fencePolicy` (and, for writers,
`createVersionedSharing`). A process left on an unfenced adapter can commit under a superseded
policy; Rolebook cannot detect it. Store tables stay colocated as above.

## Protected application updates

`createPostgresProtectedWriteAdapter` binds an existing PostgreSQL Sharing adapter
and its `createVersionedSharing` instance. It owns a SERIALIZABLE transaction and
checks authority again at its seal before atomically writing the application result,
durable receipt and outbox event. This first API supports one resource/action update.
A field-only grant cannot admit its raw SQL callback; field-mediated and lifecycle
writes have separate contracts.

Use the same `createPgExecutor(pool)` for the resource adapter and policy store,
and the matching `createPostgresPolicyFence`. The complete local projection helper
provides the identity resolver, eligibility fence and authorization-fact fence:

```ts
import {
  createPostgresLocalIdentityProjection,
  createPostgresProtectedWriteAdapter,
  createProtectedWriteMigrations,
  applyPostgresMigrations,
} from "@rolebook/sharing-postgres";

const projection = createPostgresLocalIdentityProjection({
  table: ["app", "authz_identity_projection"],
});
// Configure sharingAdapter with projection.lockEligibleSubjects and
// projection.revalidateAuthorizationFacts, then create versionedSharing using it.
const protectedAdapter = createPostgresProtectedWriteAdapter({
  adapter: sharingAdapter,
  sharing: versionedSharing,
  identity: projection.identity,
  environmentId: "production",
  authorityEpoch: "installation-epoch-1",
  journalPrefix: "app_authorization",
  maxLifetimeMs: 5_000,
});

// Run once through the application's migration owner; safe to repeat.
await applyPostgresMigrations(
  executor,
  createProtectedWriteMigrations({ tablePrefix: "app_authorization" }),
);

const scoped = protectedAdapter.forScope({ tenantId: scopeId, actor });
const outcome = await scoped.withAuthorizedTransaction(
  {
    resource: { type: "document", id: documentId },
    incarnationId,
    action: "update",
    idempotencyKey,
    payload: { title: "New title" },
    postVersion: nextVersion,
  },
  async (guard) => {
    // Every application query uses this handle. It expires with the callback.
    // Use guard.signal for cooperative cancellation of application work.
    const result = await guard.executor.query(
      "UPDATE app.document SET title = $1, version = $2 WHERE tenant_id = $3 AND id = $4 AND version = $5",
      ["New title", nextVersion, scopeId, documentId, guard.resourceVersion],
    );
    if (result.rowCount !== 1) throw new Error("Update conflict");
    return { version: nextVersion };
  },
);
```

### Managed field updates

For a narrow, callback-free update surface, configure an immutable managed descriptor and call
`withManagedUpdate()`. The descriptor names one permanent, schema-qualified application table,
its complete physical column projection in catalog order, and the writable policy-field mappings.
The adapter generates the conditional update itself; applications do not receive a SQL handle.

```ts
const protectedAdapter = createPostgresProtectedWriteAdapter({
  // …ordinary protected-write options…
  managed: {
    target: {
      schema: "app",
      table: "document",
      userColumns: ["tenant_id", "id", "version", "title", "published", "rolebook_sharing_revision"],
    },
    fields: [
      { field: "title", column: "title", codec: "text" },
      { field: "published", column: "published", codec: "boolean" },
    ],
  },
});

await protectedAdapter.forScope({ tenantId: scopeId, actor }).withManagedUpdate({
  resource: { type: "document", id: documentId },
  action: "update",
  incarnationId,
  idempotencyKey,
  expectedVersion: currentVersion,
  postVersion: nextVersion,
  patch: { title: "Revised title", published: true },
});
```

`expectedVersion` and `postVersion` are distinct opaque, non-empty tokens. Every declared
field—including a no-op value—is authorized on the locked before row and on a separately loaded
after row. A field or resource-level deny wins. The update compares tenant, resource,
incarnation and expected version, and writes exactly the configured mapped columns plus
`postVersion`; it then verifies the full projected row before journaling the receipt and outbox
event. Empty patches, unknown fields, accessors/symbols/hidden properties, non-safe integers,
implicit coercion, and unsupported nulls are rejected before SQL.

Managed targets reject views, temporary/partitioned/foreign tables, generated columns, user
triggers, rewrite rules, inheritance, projection drift, and unsupported codecs. The target's
version storage must be text or varchar. Text, boolean, and safe-integer fields map respectively
to text/varchar, boolean, and int2/int4/int8 columns. `lookupManagedReceipt(theExactIntent)` is
available for commit-outcome reconciliation; managed receipts use the separate
`managed.update.v1` operation and bind the descriptor mapping digest, so a changed mapping or
request under the same idempotency key conflicts.

The projection table is application-owned and locally authoritative. It contains
`tenant_id text`, `subject_type text`, `id text`, `eligible boolean`, `revision bigint`,
`assignments jsonb`, `groups jsonb`, `attributes jsonb`, and nullable
`expires_at timestamptz`. All other columns are NOT NULL; use a primary key on
`(tenant_id, subject_type, id)`. Assignments and groups are complete arrays; attributes
is the complete policy-visible subject attribute object. Every relevant change,
including an empty/nonempty group or assignment transition, updates this same row
and increments revision. `expires_at` must be `timestamptz` and is the earliest
validity boundary of every represented fact. Facts held in additional unfenced tables do not meet this contract.
This adapter makes no claim about freshness relative to an external identity provider.

Use [`createPostgresLocalIdentityLifecycle`](https://rolebook.dev/docs/sharing-postgres#keep-accounts-in-sync)
to provision an account, change eligibility, grant or revoke a tenant role, or remove the identity row.
Pass the same transaction that writes the profile. Repeating sign-up preserves bans and grants.
Role changes preserve eligibility. Account removal leaves resource ownership and sharing history to
the application.

The scope identifier may represent an application authorization namespace; it need
not be a SaaS organization. Identities and policy models remain application-defined.
Protected writes use database time regardless of an ordinary Sharing test clock.

Callbacks must not issue transaction control, use another executor, alter authority
settings/fence protocols, or perform external effects. The deadline aborts the scope,
rejects later guarded SQL, and bounds SQL statement/lock waits. Arbitrary JavaScript
CPU cannot be preempted; callback cancellation is cooperative through `guard.signal`.
Pool acquisition and initial driver setup precede that deadline. Configure the pool's
`connectionTimeoutMillis` and an application request deadline as well.
No transaction is automatically retried. Preserve SQLSTATE 40001, deadlock and timeout
errors for caller policy; a caught query failure still aborts the operation. The one exception
is the managed paths' table-lock phase: a lock not granted within the lifetime surfaces as
`ProtectedWriteTimeoutError` with the driver error as `cause` (see
[table locks](#table-locks-taken-by-managed-deletions-and-moves)).

For `COMMIT_OUTCOME_UNKNOWN`, call `scoped.lookupReceipt(theExactOriginalIntent)` on a
fresh connection. A matching durable receipt proves the prior outcome; absence alone
does not prove an in-flight commit cannot succeed. Never blindly replay external
side effects. Receipt lookup is a trusted server operation scoped by environment,
namespace and actor, not a replacement for request authentication.

`createPostgresProtectedWriteOutbox({ executor, tablePrefix, environmentId })` exposes
`claim({ limit, leaseMs })` and `acknowledge(deliveryToken)` for a separate worker.
Deliver claimed events outside the protected transaction; the sink must deduplicate
`eventId`. Acknowledge only after delivery and with the exact returned lease token.
Delivery is at least once. Old or expired workers cannot acknowledge a later lease.
Retain receipts for at least the application's entire retry/reconciliation horizon;
purging a receipt ends its durable replay guarantee. Automatic retention, dead-letter
administration, HTTP routes and external audit sinks are not added by this API.


### Scoped receipt lookup and worker recovery

Use `createPostgresProtectedWriteReceipts({ receiptRoute: protectedWrites.receiptRoute() })`.
`receiptRoute()` is the opaque route created once by `createPostgresProtectedWriteAdapter`; it
captures that adapter's resource type, journal prefix and environment. A missing, cloned or
foreign route throws before any journal read. Bind authenticated server context with
`.forScope({ tenantId, actor })`, then `.lookup({ idempotencyKey })` to read an immutable
committed outcome or `undefined`. Enforce application access policy before calling; this API
does not authenticate callers. An enrolled tenant passes the current gate in that checked
read before any journal access: the adapter port, captured authority epoch, current admission
and bootstrap, and whether this resource type is enrolled. A successful gate returns the stored
outcome verbatim, or `undefined` when no row matches. A refused gate — missing port, epoch
mismatch, quarantine, corrupt admission, or a type that is not enrolled — throws and does not
read the journal, so the refusal discloses neither a receipt nor a miss. Absence after a
successful gate is not proof of rollback. This key lookup does not
validate a proposed retry payload; retain `lookupReceipt(originalIntent)` /
`lookupManagedReceipt(originalIntent)` for exact-intent reconciliation.
`.lookup({ idempotencyKey })` rejects an empty, oversized, or NUL-bearing key before it opens
a read.

### Enrolled batch receipt metadata

`schemaVersion` on a receipt is the stored metadata version. It is not a journal-table schema
version. Flat writes and flat batches stay version 1. One enrolled target, including an enrolled
batch of exactly one update, stays version 2. An enrolled batch of 2–32 updates records version 3
when the tenant admission's `protected_batch_receipt_floor` is 3. Floor 2 is the default for
every tenant, including a new enrollment, and the migration backfills an existing row to 2. At
floor 2, an enrolled batch of 2–32 updates stores version 2 taken from the UTF-16-first target:
one `hierarchy` block plus the deduplicated union of the items' base revisions. That block is
evidence for its `links[0]` target only. It does not witness the other result updates. A
version-3 receipt has one `targets` entry per result update, in UTF-16 resource-id order, and
each entry's `hierarchy` block is evidence for that target. It is not a capability, and there is
no top-level `hierarchy`. A consumer selects the entry whose resource matches its result update.

Set `protected_batch_receipt_floor` to 3 on the admission row only after every receipt decoder,
writer, and metadata-decoding outbox consumer understands version 3. Drain and fence old writers
first. There is no separate control command. An old binary cannot enforce a column it does not
know. Apply the admission migration before starting this adapter. If the receipt-floor column is missing,
admission reads return `HIERARCHY_UNAVAILABLE` with reason `profile_mismatch`. Running the migration again leaves existing
rows at floor 2. The receipt key stays environment, scope, actor type, actor id, and idempotency
key. A serialization failure while opening an enrolled batch is `HIERARCHY_UNAVAILABLE` with
reason `serialization_conflict`. A floor outside 2 or 3, and a floor that changes before the
final admission fence, refuse with `HIERARCHY_UNAVAILABLE` / `protocol_floor`. That reason is the
admission field's closed refusal; it is not a change of the hierarchy protocol floor.

The outbox worker also exposes `inspectPending({ limit })` (1–1000 oldest pending rows,
including leased rows) and `retry(deliveryToken, { delayMs })` (0–300000ms). Retry requires the
current unexpired lease and immediately fences its old token, so its old ACK cannot succeed
during the delay. Claim recovers expired leases after crashes. Delivery remains at least once;
destinations must deduplicate stable event IDs within the environment.

Receipts and events are retained indefinitely. Quarantine/requeue is available as described below; pruning,
scheduling, and HTTP/console routes remain outside this API. See the [outbox delivery operations runbook](../../docs/OUTBOX_DELIVERY_RUNBOOK.md)
for access boundaries, worker control flow, and failure handling.


### Quarantine poison events and requeue explicitly

`claim()` automatically quarantines undecodable events and returns the healthy events in the batch.
If automatic quarantine fails, `claim()` throws and rolls back the entire batch. No new leases
remain and the caller receives no healthy events from that batch. If quarantine fails for a lease
that was already issued, that lease expires normally.

After the explicit additive protected-write migration, the outbox factory exposes
`claimForInspection({ eventId, leaseMs })`, `quarantine(currentToken, { reason })`,
`inspectDeadLetters({ limit })` and `requeue(quarantineToken)`. An inspection lease acquires one
exact event without decoding its payload; it never steals a live lease. Quarantine requires the
current unexpired lease, advances its fencing generation and retains the unchanged event/receipt.
Requeue requires the exact quarantine generation and advances it again; stale workers cannot
acknowledge or retry the event. Deliveries still require sink deduplication by environment/event ID.

The additive `<prefix>_dead_v1` table retains the latest quarantine/requeue state per event.
Stop/drain all old workers before migration and start only upgraded workers: old binaries do not
consult quarantine state, so mixed-version delivery is unsupported. New worker operations fail
closed if the table is absent. These are trusted environment-wide operator APIs; application
authentication/access policy is required. Payloads and receipts are never rewritten or deleted.
See the [outbox delivery operations runbook](../../docs/OUTBOX_DELIVERY_RUNBOOK.md) for rollout,
corrupt-payload handling, and crash reconciliation.

## Managed single-resource deletion

The configured protected adapter also exposes `withManagedDelete({resource, action,
incarnationId, idempotencyKey, expectedVersion})` and `lookupManagedDeleteReceipt(theExactIntent)`.
It authorizes a resource-wide destructive action and generates the conditional deletion itself.
The business row and all live owner/member/invitation/idempotency rows disappear atomically;
revision-floor, lifecycle/audit evidence, one receipt and one outbox event remain. Final policy,
identity/fact and original expiry checks can roll the whole deletion back. Exact replay recovers
the original receipt across deletion/recreation; it never deletes the replacement incarnation.

The existing managed descriptor is required. The server must select the configured destructive
action, and all participating writers must preserve the local authority contract. Additional
cascades and triggers on affected tables fail closed. General create/move/batch lifecycle and
external ancestor dependencies are not included. See the [checked usage and complete boundary](https://rolebook.dev/docs/sharing-postgres/managed-deletion).

## Managed same-tenant moves

Configure `managedMove` beside `managed` to reparent one leaf between two SQL-authoritative root parents.
`withManagedMove(intent)` checks child pre/post permissions and both parent permissions, retains direct grants,
and records one atomic receipt/event. `lookupManagedMoveReceipt(intent)` recovers exact historical outcomes.
See [configuration, usage and limits](https://rolebook.dev/docs/sharing-postgres/managed-moves).

### Table locks taken by managed deletions and moves

Before its snapshot, a managed deletion takes `SHARE UPDATE EXCLUSIVE` on ten tables at once: the
application resource table, the four live sharing tables (owner, member, invitation, idempotency),
the audit, lifecycle and revision-floor tables, and the journal's `<journalPrefix>_receipt_v1` and
`<journalPrefix>_outbox_v1`. A managed move takes the same lock on the same tables (`ONLY`, so not on
child tables) plus its parent table, and `ROW EXCLUSIVE` on the target. The locks keep foreign-key
and trigger DDL from changing the cascade the deletion relies on, and they are held until the
transaction commits or rolls back, which is at most `maxLifetimeMs` (5 seconds by default, at most
60). This is deliberate; plan for its consequences:

- `SHARE UPDATE EXCLUSIVE` conflicts with itself, so managed deletions and moves that share any of
  those tables run one at a time, across all tenants. The journal tables are shared by every
  resource type configured with the same `journalPrefix`, so all managed deletions and moves under
  one journal serialize, whatever their tenant or resource type. Ordinary sharing mutations, reads,
  managed updates and protected callback updates take weaker locks that do not conflict with it,
  and keep running.
- It also conflicts with `VACUUM` (not `FULL`), `ANALYZE`, `CREATE INDEX CONCURRENTLY`,
  `REINDEX CONCURRENTLY`, `CREATE STATISTICS` and most `ALTER TABLE` forms. Autovacuum skips a table
  it cannot lock and tries again later, so a steady stream of managed deletions or moves can
  postpone vacuuming those tables. An autovacuum worker that already holds the lock makes a managed
  deletion or move wait; PostgreSQL cancels an ordinary autovacuum that blocks another session
  after `deadlock_timeout` (1 second by default), but never an anti-wraparound one, which can hold
  the lock longer than `maxLifetimeMs`. A manual `VACUUM`, `ANALYZE` or concurrent index build that
  is waiting for the lock also queues every later managed deletion and move behind it.
- Every wait is bounded. The transaction runs `SET LOCAL lock_timeout` and `statement_timeout` at
  `maxLifetimeMs` before it locks, and the JavaScript deadline aborts the run at the same lifetime.
  A lock not granted in time ends the run with `ProtectedWriteTimeoutError` (`code:
  "PROTECTED_WRITE_TIMEOUT"`), whichever bound fires first; when PostgreSQL ended the wait
  (SQLSTATE `55P03`, or `57014` when its statement timeout fired first), the driver error is the
  `cause`. The transaction rolls back and nothing is written.
- Neither the lock wait nor a serialization failure is retried automatically: managed deletions
  and moves run one attempt. Retrying with the same intent is safe, since a committed attempt
  replays its receipt (`lookupManagedDeleteReceipt()` / `lookupManagedMoveReceipt()` answer
  whether one committed). Expect `PROTECTED_WRITE_TIMEOUT` under bursts of concurrent managed
  deletions or moves under one journal (each can hold the locks for up to `maxLifetimeMs`), during
  an anti-wraparound vacuum, a manual `VACUUM`/`ANALYZE` or a concurrent index build on one of the
  tables, and while a migration step holds a stronger lock. Treat it as retryable with backoff.

Managed update/batch/delete/move projections now validate stored-text fidelity before authorization.
See [stored-text fidelity and driver boundaries](https://rolebook.dev/docs/sharing-postgres/protected-updates#stored-text-fidelity-in-managed-operations). Exact receipt replay remains independent of current decoding.

## Optional nested teams

Rerun `createHierarchyControlMigrations` before using a graph. The new permanent tables are
`<prefix>_group_graph`, `<prefix>_group_node`, `<prefix>_group_edge`, and `<prefix>_group_repair`,
plus the highest-child index. Flat tenants are unchanged until a graph is activated for that
tenant and profile.

`createPostgresGroupGraphFacade()` is the authorized command surface (activate, link, unlink,
repair-unlink, height repair, release, and internal confirmation). Pass `groupGraph` on the
sharing adapter only for a profile whose team directory reads inside the same transaction.
The profile id is `JSON.stringify([schema, prefix])`, unmodified. Identifier limits keep the
longest legal id at 95 characters, inside the 128-character opaque-id bound.
`ids_never_reused` is an explicit declaration; `teamIdsGloballyUnique` does not imply it.

A nested write takes `LOCK TABLE ... IN SHARE MODE` on the membership table before the
transaction's first read, so the snapshot includes every team change the lock waited for. It then
share-locks the graph row before the resource lock and, after eligibility, `FOR SHARE`-locks
registry endpoints. The membership read is `DISTINCT`, which cannot take `FOR SHARE`; the table
lock is what excludes an insert into an empty membership set. See
[lock order](https://rolebook.dev/docs/sharing-postgres/fences#nested-teams-lock-order) for
offboarding transactions and custom executor wrappers. A different valid lineage conflicts. Duplicate,
over-cap, or malformed evidence is unavailable. Invitation audits store the canonical direct
groups in `lineage_direct` and the lineage witness encoding in `lineage_witness`. An old PostgreSQL role must be denied on the four graph relations
before activation. This package does not import `@rolebook/teams`.

## Named authorized queries

`createPostgresAuthorizedQueries({ adapter, sharing, identity, queries, listingCursorKey,
environmentId })` serves a small, fixed set of named queries over the adapter's own resource
table: registered filters, one declared sort and keyset pagination. A page returns only resource
keys (`{ type, id }`) for which the bound actor is allowed the query's action, each checked by the
canonical Sharing/Core decision inside the page's own transaction. It never returns application
columns.

```ts
const queries = createPostgresAuthorizedQueries({
  adapter, // the createPostgresSharingAdapter built with fencePolicy, on a createPgExecutor executor
  sharing, // the createVersionedSharing instance whose policy store uses that same executor
  identity: createPostgresLocalIdentityProjection({ table: "identity_projection" }).identity,
  queries: [
    {
      name: "recentDocuments",
      version: "v1",
      resourceType: "document",
      action: "read",
      schemaVersion: "s1",
      table: "document", // must equal the adapter descriptor; unqualified; text tenant and ID
      tenantColumn: "tenant_id",
      idColumn: "id",
      filters: {
        status: { column: "status", type: "string", operators: ["eq", "in"], disclosable: true },
      },
      sort: { column: "rank", type: "integer", direction: "desc", nulls: "last", disclosable: true },
    },
  ],
  listingCursorKey: [queryCursorKey], // explicit; there is no random default
  environmentId: "orders-g1", // one logical dataset and cursor generation; see below
});

const result = await queries
  .forTenant({ tenantId, actor, context: {}, sessionBinding: session.authorityId })
  .query({ name: "recentDocuments", filters: [{ field: "status", op: "eq", value: "open" }] });
// { ok: true, page: { items, nextCursor?, exhausted, completion, evaluatedAt, ... } }
// or { ok: false, code: "INVALID_REQUEST" | "INVALID_CURSOR" | "CURSOR_STALE_RESTART" | "QUERY_UNAVAILABLE" }
await queries.close(); // at shutdown; never closes your pool
```

Construction performs no database I/O and throws `QueryConfigurationError`
(`QUERY_CONFIGURATION_INVALID`) for any invalid or missing capability: an adapter not built on an
original `createPgExecutor` executor, a policy store on another executor, an unenforced or
mismatched policy fence, a resolver without `resolveQueryPrincipalInTransaction`, a source table,
tenant or ID column that differs from the adapter's descriptor, or an invalid registry.
`forTenant()` throws the same error for an invalid trusted binding. `query()` never throws for an
operational failure. `close()` rejects new requests, ends the pages in flight and waits up to
1,000 ms for their connections to settle, else rejects with `QueryCloseError`
(`QUERY_CLOSE_FAILED`); a later call waits on the same cleanup again.

Bounds:

- 1 to 64 queries with unique names, at most 16 filter names each, 64 KiB per definition and
  1 MiB for the registry. Names are `[A-Za-z][A-Za-z0-9_-]{0,63}`; SQL identifiers are
  unqualified `[A-Za-z_][A-Za-z0-9_]{0,62}`, quoted, never expressions.
- A request is at most 16 KiB, depth 8, 512 nodes, 16 predicates and `in` lists of 1 to 32
  values; `limit` is 1 to 100 (default 25). Strings are at most 512 UTF-16 units with no C0
  control character, DEL or unpaired surrogate.
- A page checks at most 2,000 candidates in batches of at most 200 and ends within 2,000 ms,
  pool acquisition included. At most 32 pages per factory may be in flight, including pages whose
  caller already received `QUERY_UNAVAILABLE` but whose connection has not settled yet.
- Cursors are 10,980 characters whatever the position, sealed under the `rolebook/named-query/v1`
  format from your `listingCursorKey` keys (one to eight; the first seals, every key opens), and
  bound to the environment, tenant and actor. Each is a 15-minute lease from its page's database
  time; keep a removed key in the list for at least 15 minutes plus your clock skew.

**Continuation domain (`environmentId`).** `environmentId` is part of every cursor's
authenticated data, together with the tenant and the actor. It names one logical dataset and one
generation of continuation, not merely a deployment stage: factories that share the value and a
key open each other's cursors, whichever first-party driver serves them.

- Keep the same `environmentId` and keys across a driver switch (for example SQLite to
  PostgreSQL) only when existing cursors are meant to continue. Change it after a restore, a
  reseed or a cutover that should invalidate them. Removing a key from `listingCursorKey` also
  invalidates every cursor sealed under it.
- The codes do not change. Another environment, a key that is no longer listed, another tenant
  or another actor is `INVALID_CURSOR`, decided before any database work. An authenticated cursor
  whose query, filters, context, session binding or profile no longer match is
  `CURSOR_STALE_RESTART`, also before any database work; one whose effective policy no longer
  matches, whose lease has expired, or that was issued later than the page's database time is
  `CURSOR_STALE_RESTART` from inside the page transaction, so the databases that serve one
  traversal need clocks that agree.
- `environmentId` is not checked against anything in the database. It is your statement that two
  deployments hold the same logical dataset: two unrelated databases configured with the same
  value and keys accept each other's cursors. Every page is authorized again, so the consequence
  is a wrong starting position, never a grant.
- Matching digests establish compatible definitions, not identical data. Both drivers use the same
  `sql-binary-v1` order, so a page resumed on the other driver starts after the cursor's position;
  this is the same live traversal over independent snapshots, with no replication consistency and
  no frozen result set.

**Provisioning and rotation.** Choose one `environmentId` per logical dataset and generation, and
give it and the same `listingCursorKey` list to every instance that should continue the others'
cursors. To rotate a key, add the new key to every instance, then list it first, and keep the old
key listed for at least the 15-minute cursor lease plus your clock-skew allowance.

What a page guarantees, and what it does not:

- **Local snapshot.** One page is one `SERIALIZABLE READ ONLY` transaction on one connection.
  Policy, identity, candidate and resource reads and every check share its snapshot and one
  database `evaluatedAt`. The trusted `context` and `sessionBinding` you pass are application
  facts, not database state: context used for authority must come from your own trusted request
  path.
- **Live traversal.** Pages are independent snapshots. Inserts, deletes and changed sort values
  between pages can repeat or omit items across a traversal; no multi-page snapshot is promised.
  Every returned item was allowed at its own page's snapshot, not later. A grant or revocation does
  not restart a traversal; a changed effective policy, query definition, filter set, context or
  session binding does (`CURSOR_STALE_RESTART`). Invalidate cursors after a session security change
  by changing `sessionBinding`.
- **Bounded progress.** A page can be empty and not exhausted: continue with `nextCursor` until
  `exhausted` is `true`. `completion: "budget_limited"` means the 2,000-candidate cap stopped the
  page. There are no totals and no counts.
- **Fail closed.** A timeout, a serialization failure, schema drift, a value outside the storage
  profile, a source row without managed sharing state, or an ineligible or expired actor answers
  `QUERY_UNAVAILABLE` with no partial page. A candidate is returned only when the canonical check
  allows it. It is skipped when the check denies it (an explicit deny or no grant) or when no
  binding can be built from its stored state, such as a membership whose role is no longer
  mapped (a retired custom role): that is the canonical denial, exactly as `authorize()` denies
  the resource and `listAccessible()` skips it. A check Core cannot make for the actor (an
  assignment with an unknown or mis-scoped role) or an answer outside Core's valid decisions makes
  the page `QUERY_UNAVAILABLE`, never an empty or shortened page. Nothing is retried. A statement that ignores
  cancellation keeps its page slot and connection until it settles; the connection is then rolled
  back and discarded, never returned clean. No deadline here is a hard real-time guarantee.

`disclosable: true` is an attestation, not a protection: every subject who may run the query and
receive this action's resources may learn the filtered and sorted column values by inference,
through which items a filter returns and in what order. Register a separate query (or action)
where audiences differ. Rolebook does not infer field permissions.

Storage profile: `integer` columns must be `smallint`, `integer` or `bigint` (a `bigint` outside
the JavaScript safe-integer range makes the page unavailable, never rounded); `string` columns
`text` or `varchar` (not `char(n)`); `boolean` columns `boolean`. Strings compare in binary UTF-8
order under `COLLATE "C"`, which requires a UTF8 database. The tenant and ID columns must be
non-null `text` or `varchar`: native `uuid` source keys are not supported by this first profile
(`resourceSqlType: "uuid"` adapters are refused at construction). The table must hold exactly one
row per initialized resource with `unique (tenant, id)`; migrations must enforce the declared
types, since rows a filter excludes are never read and so never validated.

Indexes are a deployment prerequisite for performance, never for correctness. Each query needs one
index matching its tenant, sort and ID order with the binary collation, for example for
`sort: { column: "rank", direction: "asc", nulls: "first" }`:

```sql
CREATE INDEX document_by_rank ON document (tenant_id COLLATE "C", rank ASC NULLS FIRST, id COLLATE "C");
```

For a `string` sort, add `COLLATE "C"` to the sort column too, and index the registered filters
your workload needs. Confirm with `EXPLAIN` that the page statement uses the index.

This first delivery does not provide HTTP exposure, effective-subject or all-action queries,
graph inheritance, ORM translation, application-column projection, multi-page frozen snapshots,
remote identity profiles or native UUID source keys.

## Guardrails approval store

`@rolebook/sharing-postgres/guardrails` exports `createPostgresApprovalStore`, a durable
`ApprovalStore` for `@rolebook/guardrails`, with `createPostgresApprovalStoreMigrations` and
`applyPostgresApprovalStoreMigrations`. `@rolebook/guardrails` is an optional peer dependency used
only by this entry: the package root never references it, so an application without guardrails
does not install it.

```ts
import { createApprovals } from "@rolebook/guardrails";
import {
  applyPostgresApprovalStoreMigrations,
  createPostgresApprovalStore,
} from "@rolebook/sharing-postgres/guardrails";

await applyPostgresApprovalStoreMigrations(executor, { schema: "rolebook" });
const approvals = createApprovals({
  store: createPostgresApprovalStore({ executor, schema: "rolebook" }),
  guardrails,
  tenant,
});
```
