# `@rolebook/sharing-sqlite`

Driver-neutral SQLite storage for `@rolebook/sharing`, for local-first, edge, and desktop
applications. It gives the same guarantees as `@rolebook/sharing-postgres` (tenant-scoped reads,
fenced mutations, revision compare-and-increment, idempotency, audit, fail-closed migrations) and
passes the same `@rolebook/sharing-testkit` contract. The Bun path form loads bun:sqlite on demand. The
application supplies a small parameterized query and transaction executor, and thin executors ship
for bun:sqlite (`@rolebook/sharing-sqlite/bun`) and `@libsql/client`
(`@rolebook/sharing-sqlite/libsql`, an optional peer dependency, for local databases only).

Each adapter is for exactly one concrete resource table. `applyResourceSharingMigrations()` creates
separate owner, member, invitation, audit, idempotency, lifecycle, and revision-floor tables. The
live state (owner, member, invitation, and idempotency rows) has a composite foreign key to the
application table's `(tenant, id)` key that cascades deletes, and a guard trigger on the
application table refuses to change that key while live rows reference it. `sharingTablePrefix` is
required, lowercase, and globally unique per concrete descriptor, so two application tables that
expose the same Rolebook resource type cannot share rollback targets.

```ts
import {
  applyResourceSharingMigrations,
  createSqliteMembershipEligibilityFence,
  createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";

// Rolebook opens app.db on a connection only it uses (WAL, foreign keys on). Your application
// opens its own connection for its own statements.
const executor = createBunSqliteExecutor("app.db");
// At shutdown, await executor.close(): the call already running finishes, queued and later calls
// are rejected with "SQLite executor is closed", and the connection closes.

const resource = {
  resourceType: "project",
  table: "project",
  tenantColumn: "workspace_id",
  idColumn: "id",
  resourceVersionColumn: "version",
  sharingTablePrefix: "project",
  resourceFromRow: projectRowToTrustedResource,
} as const;

await applyResourceSharingMigrations(executor, resource);
const adapter = createSqliteSharingAdapter({
  executor,
  resource,
  lockEligibleSubjects: createSqliteMembershipEligibilityFence({
    table: "member", // configure Better Auth's actual table and field mapping
    tenantColumn: "organization_id",
    subjectIdColumn: "user_id",
  }),
});
```

With libSQL, build the executor from a local-file client instead:

```ts
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";

// Resolve the filename once at startup. Both clients use the same absolute URL.
const url = pathToFileURL("app.db").href;
const applicationClient = createClient({ url });
const executor = createLibsqlExecutor(() => createClient({ url }));
await executor.query("PRAGMA journal_mode = WAL");

// At shutdown, close each client through its owner.
await executor.close();
applicationClient.close();
```

Use `@libsql/client` 0.17.x and a local file. On first use, a main database without a file
(including `:memory:` or `file::memory:`) raises a `TypeError` and retires the executor. A transaction
takes over the client's connection, so the next connection would see a new in-memory database.
If you use a relative file URL, keep the process working directory fixed for the lifetime of both clients. libSQL can reopen the configured path after a transaction or during reconnect.
Your application creates a separate client using the same SQLite library instance in that process. Passing a client object (accepted
before 2.0.0) throws
`SqliteExecutorSourceError`. `close()` lets the calls already running finish, rejects queued and later
calls with "libSQL executor is closed", and closes its client.

Remote libSQL (Turso, sqld) is **not supported**: `createLibsqlExecutor()` throws a `TypeError`
when the client's `protocol` is anything but `"file"` (an `http:`, `https:`, `ws:`, `wss:`, or
`libsql:` URL), before any statement runs. The server closes an idle interactive-transaction
stream after a short timeout, so a lifecycle callback that awaits slow work would lose its
transaction, and it is unverified that the server's write-lock error is recognized as retryable or
that `PRAGMA foreign_keys` and `journal_mode` answer remotely. An embedded replica (a `file:` URL
with a `syncUrl`) is a local client and is accepted; see its read-lag limit under the concurrency
model.

## WAL is required

For the raw libSQL executor, recovery after a busy write is verified in WAL mode. In rollback-journal
mode a reader can block a writer's COMMIT. The native driver can then retain a lock that blocks
every writer even after rollback and client close, until the driver releases the statement or the
process restarts.

A file database must be in WAL mode (`PRAGMA journal_mode = WAL`; set it once, it persists in the
file). In the rollback-journal modes (`delete`, the SQLite default, `truncate`, `persist`), an open
read transaction on one connection makes another connection's `COMMIT` fail with `SQLITE_BUSY`, so
the adapter's deferred read snapshots and immediate writes would starve one another and surface raw
busy errors once retries run out. `applyResourceSharingMigrations()` and every write transaction the
adapter opens read the journal mode and throw `SqliteJournalModeError` (`code:
"SQLITE_JOURNAL_MODE_UNSUPPORTED"`) unless it is `wal`. For synchronous executors, in-memory and temporary databases are exempt:
no other connection can share them (a shared-cache in-memory database is the one exception, and its
table locks surface as `SQLITE_LOCKED_SHAREDCACHE`, which is retried).

## Executor contract

`ParameterizedSqliteExecutor` has two methods:

- `query(sql, values)` runs one statement with anonymous `?` parameters and returns `{ rows,
  rowCount }`. Values are strings, numbers, bigints, booleans (bound as the INTEGER 1 or 0), `null`, or
  `Uint8Array`. Every statement the
  package sends is a single statement, so drivers whose `prepare()` accepts only one work unchanged.
- `transaction({ behavior }, operation)` runs `operation` on one connection between `BEGIN
  IMMEDIATE` (for `behavior: "immediate"`) or `BEGIN DEFERRED` (for `"deferred"`) and `COMMIT`,
  rolls back when it throws or when `COMMIT` fails, keeps every other caller's statements off that
  connection while it is open, and rejects nested transactions.

The adapter cannot verify `BEGIN IMMEDIATE` from inside the transaction: unlike PostgreSQL's
`SHOW transaction_isolation`, SQLite exposes no SQL that reports whether the connection holds the
write lock (only the C API's `sqlite3_txn_state()` does). The fence does not depend on it for
correctness, because every SQLite transaction is serializable: a transaction a non-conforming
executor opened as `DEFERRED` that read authority and then tries to write fails with
`SQLITE_BUSY` (in WAL mode `SQLITE_BUSY_SNAPSHOT`) when another connection committed after its
read, and the adapter retries the whole unit of work. What `IMMEDIATE` buys is liveness: writers
queue on the busy timeout up front instead of discarding work. The protected-write API accepts only
the shipped executors (`createBunSqliteExecutor()`, `createLibsqlExecutor()` and the worker-backed
`createBunSqliteQueryExecutor()`), recognised by the package's own record of the executors it made
rather than by their shape, which issue `BEGIN IMMEDIATE` themselves.

`rowCount` is the number of returned rows for statements that return rows, otherwise the driver's
change count. Drivers disagree on whether change counts include foreign-key cascades and trigger
writes (bun:sqlite includes them), so the adapter never decides on a change count: every statement
whose effect it checks has a `RETURNING` clause. `RETURNING` needs SQLite 3.35; STRICT tables need
3.37; `json_each` needs JSON support, built in since 3.38.

**The executor's connection is the executor's alone.** Only the executor runs statements on it;
your application opens its own connection for its own work. Rolebook does not support sharing a
connection with the application, and none of its checks makes that safe. `createBunSqliteExecutor`
takes either a path (`createBunSqliteExecutor("app.db")`: Rolebook opens the file with bun:sqlite,
in WAL with `synchronous = FULL` and foreign keys on; only the exact string `":memory:"` is in
memory, and a path that is empty, padded with whitespace, a URI or a network path throws
`SqliteDatabasePathError`) or a function that opens a new connection nothing else holds
(`createBunSqliteExecutor(() => new Database("app.db"))`). Both forms take a closed list of options
(`{ create }` for a path; `{ enableForeignKeys, allowBusyTimeout }` for a function) and throw
`SqliteExecutorOptionsError` for anything else. Passing a connection object throws
`SqliteExecutorSourceError`: that form, which let the application keep the connection, is removed.
`close()` lets the call already running finish, rejects every queued and later call with "SQLite executor is closed", and closes the connection. The function form turns foreign keys on (unless
`enableForeignKeys: false`) and checks `busy_timeout`, but sets nothing else: WAL mode, `synchronous`
and any other connection setting are the application's job in that form.

A connection of its own has two costs. Your application's writes contend with Rolebook's: a write of
yours that meets an open sharing write transaction fails with `SQLITE_BUSY` (retry it, for example
with `withImmediateRetry()`), and Rolebook's busy retry covers the other direction. And an in-memory
database belongs to the connection that opened it: the executor's `":memory:"` database is reached
only through the executor, so a test that needs an independent observer uses a temporary file and a
second connection. To commit application rows with sharing rows, run them in the transaction Rolebook
hands out: `withLifecycleTransaction()`, `withImmediateTransaction()`, or a mutation's
`hooks.beforeCommit`.

The executor queues every statement and transaction on its connection behind the transaction in
progress, and fails fast instead of deadlocking when code inside a transaction calls the outer
executor. SQL must be a string and values an array of strings, numbers, bigints, booleans (bound as
the INTEGER 1 or 0), nulls and `Uint8Array`s; they are copied once before any check, and anything
else (`undefined`, a `Date`, an object of named parameters, holes, getters, a bigint outside the
signed 64-bit range, a `Uint8Array` over a detached buffer) throws
`SqliteStatementInputError` before anything runs. It prepares a new statement for every call with `database.prepare()` and
finalizes it after its one run. It never uses bun's `Database.query()` cache: a cached statement
keeps the column names it read on its first run, so after an `ALTER TABLE` on any connection,
SQLite re-prepares it against the new columns while bun still labels the values with the old names.
`SELECT *` then puts one column's value under another column's name, and a conditional deny that
reads, say, `visibility` evaluates some other column. Preparing per call costs about 1 to 10 µs per
statement on bun; in a local benchmark on a WAL file it raised `readAccess` from about 25 to 55 µs
and a grant from about 180 to 240 µs.

The function form accepts any synchronous driver with the same shape. `prepare(sql)` must return a
newly prepared statement on every call, never a cached one; `finalize` is optional; `close()` is
required. better-sqlite3 and node:sqlite need only a small wrapper, returned by the function:

```ts
import BetterSqlite3 from "better-sqlite3";

const executor = createBunSqliteExecutor(() => {
  const database = new BetterSqlite3("app.db");
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = FULL");
  database.pragma("busy_timeout = 0");
  return {
    prepare(sql) {
      const statement = database.prepare(sql);
      return {
        columnNames: statement.reader ? statement.columns().map((column) => column.name) : [],
        all: (...values) => statement.all(...values),
        run: (...values) => statement.run(...values),
      };
    },
    get inTransaction() {
      return database.inTransaction;
    },
    close: () => database.close(),
  };
});
```

For node:sqlite, wrap `DatabaseSync` the same way, using `statement.columns()` and
`database.isTransaction`. better-sqlite3 names a statement's columns after its first step, so its
rows always carry the columns the statement ran against. node:sqlite counts them before that step:
the first statement after another connection changed a table can drop trailing columns or throw.
Inside the executor's transactions that cannot happen (see below), and the adapter never reads with
`*` (see [Reads and candidate cursors](#reads-and-candidate-cursors)); outside a transaction, list
the columns you read. One synchronous `Database` is one connection: open one connection (and
executor) per concurrent writer you want. With several connections to one file in a single process,
keep `PRAGMA busy_timeout` at 0, because a synchronous busy wait blocks the event loop the lock
holder needs in order to finish; the adapter's retry waits asynchronously instead.
`createBunSqliteExecutor()` reads the setting and throws unless it is 0; pass `{ allowBusyTimeout:
true }` only for a connection that is alone in its process (one connection per worker process).
better-sqlite3 defaults to a 5000 ms timeout, so set `database.pragma("busy_timeout = 0")` in the
function, as above.

The Bun executor reads the connection's transaction state when a call starts, before each of its
statements inside a transaction, and before its `COMMIT`, and fails closed on what it finds. In a
transaction it did not begin: `SqliteForeignTransactionError`. Its transaction ended by a `COMMIT` or
`ROLLBACK` it did not run: `SqliteTransactionEndedError`, and nothing more runs for that transaction,
no `ROLLBACK` either. Its `ROLLBACK` after a failure throws or leaves the transaction open:
`SqliteCleanupFailedError`, which keeps the operation's error in `originalError`, not `cause`. The
state is unreadable if a read throws or returns a non-boolean after creation. The executor reports
`SqliteTransactionStateUnknownError` (when a call starts, before a statement or
`COMMIT`), `SqliteCleanupFailedError` (after a failing statement or during cleanup) or
`SqliteCommitOutcomeUnknownError` (after its `COMMIT` threw), with the read's error in `readError`.
After any of these the executor is retired: it, every other executor on that connection object and
all queued work reject with `SqliteExecutorRetiredError` (the cause is in `retiredBy`). SQLite's own
rollback after one of the executor's statements failed reports that statement's error and does not
retire it, and neither does a `COMMIT` that throws with the state readable
(`SqliteCommitOutcomeUnknownError`: reconcile through the receipt). None of these is retried as a busy
error. The checks cannot see code that holds the connection run `ROLLBACK` and `BEGIN` between two of
them, a statement that joins a Rolebook transaction, or what Rolebook wrote before another `COMMIT`:
they make breaking the one-connection rule fail closed where they can, not safe.

Every transaction a shipped executor opens runs `SELECT 1 FROM main.sqlite_schema LIMIT 1` first.
Its first step opens the read snapshot and reloads the connection's cached schema when another
connection changed it, so every statement in the transaction is prepared against the schema it
runs on, and drivers that name columns before a statement's first step label them correctly.

Never open one database file through two copies of SQLite in one process, for example bun:sqlite
and libSQL (each bundles its own) or bun:sqlite and better-sqlite3. POSIX file locks belong to the
process, so a closing connection of one copy cannot see the other copy's connections, concludes
it is the last one, and deletes the WAL and shared-memory files the other copy still has mapped.
That copy then keeps reading an old snapshot, including memberships revoked since, until it
reopens: on Linux a libSQL client stayed on its old schema and rows across commits made through
bun:sqlite that way. This is SQLite's documented "multiple copies of SQLite in one application"
hazard. Separate processes, or several connections through one library, are safe.

Transactions handed to a callback refuse transaction-control statements (`BEGIN`, `COMMIT`, `END`,
`ROLLBACK`, `SAVEPOINT`, `RELEASE`), both in the shipped executors and in the transaction the adapter
passes to lifecycle callbacks, so a callback that catches a lifecycle conflict cannot commit the
partial state rollback-only marking exists to discard.

`createLibsqlExecutor(() => createClient({ url }))` requires `@libsql/client >=0.17.0 <0.18.0` and maps `immediate` to
libSQL's `transaction("write")` (`BEGIN IMMEDIATE`) and `deferred` to `transaction("deferred")`.
Each libSQL transaction gets its own connection, so concurrent transactions from one client contend
through the write lock rather than queueing in JavaScript. Integral numbers are bound as integers
(libSQL otherwise binds every number as REAL). The libSQL client prepares each statement against the
connection's cached schema and names the result columns before the first step, so after another
connection changes a table its first `SELECT *` would carry the old names. Besides the schema read
that starts each transaction, a bare `query()` normally runs its statement between `BEGIN DEFERRED` and
`COMMIT` on the client's own connection, behind the same schema read, one call at a time with the
executor's other `BEGIN`s. It no longer uses `client.batch()`, whose cleanup runs `ROLLBACK` when its
`BEGIN` is refused and so ends a transaction other code opened on that connection. A `BEGIN`
refused because a transaction is already open throws `SqliteForeignTransactionError` and retires the
executor. Inside `transaction()` the executor checks `closed` before and after each statement and
before `COMMIT`. An unreadable or non-boolean value immediately after a successful statement
retires the executor with `SqliteTransactionStateUnknownError`. No later statement, `COMMIT`
or `ROLLBACK` runs for that transaction, so the connection may keep its write lock. The
documentation's "The executor on libSQL" section lists the checks the SDK leaves no way to make.
Bare queries starting with `PRAGMA`, `VACUUM`, `ATTACH` or `DETACH` execute directly without
a transaction. Queries on the callback's executor stay on the transaction.
Top-level `query()` refuses transaction-control statements (`BEGIN`, `COMMIT`,
`END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`); use `transaction()` instead. `@libsql/client` 0.18.0 is
currently excluded because its local connection pool returns `SQLITE_BUSY`-failed `BEGIN`
connections to the idle pool with an unfinalized native statement, breaking subsequent commits, and
its `reconnect()` closes active pooled transactions. Its pooled client also gives every `execute()`
call its own connection, so a bare `query()`'s `BEGIN` would not hold: the executor checks this
before its first statement and refuses such a client with a `TypeError`.

## Worker-backed executor (`@rolebook/sharing-sqlite/bun-query`)

bun:sqlite calls are synchronous, so a Promise timeout cannot stop a statement that is running in
the same thread. `createBunSqliteQueryExecutor({ filename, maxConnections })` runs every connection
in a library-owned Bun worker thread instead: one persistent worker per connection, each running a
fixed module shipped in this package and receiving only SQL text and bound values. It is the
executor the authorized query factory requires, and the same object is what you pass to
`createSqliteSharingAdapter()` and `createSqlitePolicyStore()`. It runs only on Bun.

```ts
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";

const executor = createBunSqliteQueryExecutor({ filename: "/var/lib/app/app.db", maxConnections: 4 });
// ... createSqliteSharingAdapter({ executor, ... }), createSqlitePolicyStore({ executor }) ...
await executor.close();
```

- `filename` must be an absolute local path in canonical form with no leading or trailing whitespace; URIs, `:memory:`, relative paths and
  `//` or UNC network roots are refused. `maxConnections` is an integer from 1 to 32 (default 4).
  Invalid options throw `QueryConfigurationError` (`code: "QUERY_CONFIGURATION_INVALID"`).
  Construction does no I/O; workers start when work needs them. Each worker verifies that SQLite opened the requested main file. A mismatch raises `QueryConfigurationError`.
- The database file must already exist with `PRAGMA encoding` UTF-8 and `PRAGMA journal_mode`
  WAL. A worker never creates, converts or migrates the file; any other encoding or journal mode
  fails with `QueryConfigurationError`. Each worker turns `PRAGMA foreign_keys` on and sets
  `PRAGMA synchronous = FULL` for its connection, and verifies both with `busy_timeout` 0. Run the sharing and policy-store migrations as usual, through this executor or any
  other. A worker that finds the file busy while it starts, as when another connection is
  rebuilding the WAL index after a cold start or an unclean shutdown (`SQLITE_BUSY_RECOVERY`),
  reads it again after pauses totalling at most 191 ms; still busy after that, the call fails with
  that SQLite busy error, which the adapter's busy retry recognizes.
- It keeps the whole executor contract above: deferred and immediate transactions, a caught SQL
  error stays sticky and rolls back, nested and finished transactions are refused, and a `COMMIT`
  whose outcome is unknown throws `SqliteCommitOutcomeUnknownError`. A transaction owns one worker
  until it ends, and each of its messages carries a token only that transaction holds. Ordinary
  work waits for a free connection in arrival order, and ordinary immediate transactions take
  turns in submission order on each executor before acquiring a connection. A writer waiting for
  its turn past 30 seconds (including a re-entrant write that lost its async context) rejects with
  `QueryUnavailableError` (`code: "QUERY_UNAVAILABLE"`) before acquiring a connection. Deferred
  transactions and query leases can use other connections while a writer holds its turn. Protected
  writes bypass this queue and can receive a retryable SQLite busy error. `query()` refuses
  transaction-control statements. Connection settings, `ATTACH` and temporary tables apply to one
  pooled connection only, so do not rely on them.
- The pool discards a worker that reports failed snapshot cleanup or cannot confirm rollback
  after a known failure or timeout. The executor throws `SqliteCleanupFailedError` with
  `originalError` for ordinary transactions, protected work and failed read-only callbacks.
  Losing the worker before a setup or scoped statement reply can give `QUERY_UNAVAILABLE`
  without diagnostics. Ending a lease after a successful read-only callback can also fail
  with `QUERY_UNAVAILABLE`. A failed state read stops the worker immediately.
- One message is capped at 2 MiB of UTF-8 in each direction. An oversized request is refused
  before it is sent; an oversized result is refused before it is accepted. Both fail with
  `code: "QUERY_UNAVAILABLE"`. A writing statement outside a transaction whose result is refused
  this way has still run.
- `close()` refuses new work, terminates the workers this executor owns, and resolves once every
  exit is confirmed. When that takes longer than 1000 ms it rejects with `QueryCloseError` (`code:
  "QUERY_CLOSE_FAILED"`); a later call waits again on the same cleanup. A caller whose `COMMIT`, or
  statement outside a transaction, was in flight gets `SqliteCommitOutcomeUnknownError`: a killed
  worker may have committed, so reconcile before retrying. Any other transaction in flight was
  never committed.
- There is no hard real-time guarantee. Terminating a worker stops it only when the SQLite call it
  is in returns; until its exit is confirmed it keeps its connection slot, and a replacement starts
  only after that, when work needs one. A statement that never returns keeps its slot, and
  `close()` keeps rejecting.
- Workers are threads of your process: they end with it, and the operating system releases their
  locks. Idle workers do not keep the process alive.
- The protected-write API accepts this executor; build the Sharing adapter, the policy store and
  the protected-write adapter on the same object. How its lifetime, `COMMIT` outcome, receipts and
  named queries interact is described under
  [protected writes on the worker executor](#protected-writes-on-the-worker-executor).

## Named authorized queries

`createSqliteAuthorizedQueries({ adapter, sharing, identity, queries, listingCursorKey,
environmentId })` serves a small, fixed set of named queries over the adapter's own resource
table: registered filters, one declared sort and keyset pagination. A page returns only resource
keys (`{ type, id }`) for which the bound actor is allowed the query's action, each checked by the
canonical Sharing/Core decision inside the page's own transaction. It never returns application
columns. It runs only on Bun, because it requires the worker-backed executor.

```ts
import {
  createSqliteAuthorizedQueries,
  createSqliteLocalIdentityProjection,
  createSqlitePolicyFence,
  createSqlitePolicyStore,
  createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";

// One executor object for the adapter, the policy store and the query factory.
const executor = createBunSqliteQueryExecutor({ filename: "/var/lib/app/app.db" });
const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
const adapter = createSqliteSharingAdapter({
  executor,
  resource, // its table, tenantColumn and idColumn are the queries' source
  fencePolicy: createSqlitePolicyFence(),
  lockEligibleSubjects: projection.lockEligibleSubjects,
});
const sharing = await createVersionedSharing({
  /* ... */ policyStore: createSqlitePolicyStore({ executor }),
});

const queries = createSqliteAuthorizedQueries({
  adapter,
  sharing,
  identity: projection.identity,
  queries: [
    {
      name: "recentDocuments",
      version: "v1",
      resourceType: "document",
      action: "read",
      schemaVersion: "s1",
      table: "document", // must equal the adapter descriptor; unqualified
      tenantColumn: "tenant_id",
      idColumn: "id",
      filters: {
        status: { column: "status", type: "string", operators: ["eq", "in"], disclosable: true },
      },
      sort: { column: "rank", type: "integer", direction: "asc", nulls: "last", disclosable: true },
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

await queries.close(); // drains this factory's pages; never closes the executor
await executor.close(); // at shutdown: the executor owns its workers
```

### The worker executor is required

The adapter must be built on an executor made by `createBunSqliteQueryExecutor()` (checked by
provenance, not by shape), and the versioned sharing instance's policy store on that same object.
The synchronous `createBunSqliteExecutor()`, `createLibsqlExecutor()` and any other
`ParameterizedSqliteExecutor` are refused for this API only, because a synchronous SQLite call
cannot be interrupted by a deadline; their other uses are unchanged. Construction performs no
database I/O and throws `QueryConfigurationError` (`QUERY_CONFIGURATION_INVALID`) for any invalid
or missing capability: another executor, a policy store on another executor, an adapter without
an enforced `fencePolicy` or with one for another policy store, a resolver without
`resolveQueryPrincipalInTransaction`, a source table, tenant or ID column that differs from the
adapter's descriptor, or an invalid registry. `forTenant()` throws the same error for an invalid
trusted binding. `query()` never throws for an operational failure.

`createSqliteLocalIdentityProjection().identity` provides `resolveQueryPrincipalInTransaction`. It
returns the same complete local projection as `resolvePrincipalInTransaction`, but judges every
expiry against the page's captured database time instead of sampling the clock again, and
reports expiries as ISO 8601 millisecond instants.

### One page

One page is one query lease of the executor: a read-only `BEGIN DEFERRED` transaction on one
worker connection, whose file snapshot `SELECT 1 FROM main.sqlite_schema LIMIT 1` opened before
the page reads anything. Its first statement reads the database clock; that one `evaluatedAt`
governs every expiry of the page. Policy, identity, candidate, membership, ownership and resource
reads and every canonical check run in that transaction. The transaction runs no DML and never
commits; it is rolled back when the page ends.

- The lease is bounded by what is left of the page's 2,000 ms deadline, which includes request
  validation, a worker's start-up and every statement. With less than 1 ms left the page is
  `QUERY_UNAVAILABLE` without asking for a lease. When the deadline passes, the page is
  `QUERY_UNAVAILABLE` at once and the executor terminates the worker that owns the connection;
  that connection slot stays occupied until the worker's exit is confirmed (a running SQLite
  statement finishes first), and a replacement starts only when work needs one.
- A page never waits for a connection. When every connection of the executor (`maxConnections`) is
  leased or busy, or this factory already has 32 pages in flight (pages whose caller already
  received `QUERY_UNAVAILABLE` but whose lease has not ended count too), the page is
  `QUERY_UNAVAILABLE`. Nothing is retried.
- `close()` rejects new requests, ends the pages in flight and waits up to 1,000 ms for their
  leases to end, else rejects with `QueryCloseError` (`QUERY_CLOSE_FAILED`); a later call waits on
  the same cleanup again. It never closes the executor: `executor.close()` owns the workers.

Bounds:

- 1 to 64 queries with unique names, at most 16 filter names each, 64 KiB per definition and
  1 MiB for the registry. Names are `[A-Za-z][A-Za-z0-9_-]{0,63}`; SQL identifiers are
  unqualified `[A-Za-z_][A-Za-z0-9_]{0,62}`, quoted, never expressions, and the table is always
  read from `main`.
- A request is at most 16 KiB, depth 8, 512 nodes, 16 predicates and `in` lists of 1 to 32
  values; `limit` is 1 to 100 (default 25). Strings are at most 512 UTF-16 units with no C0
  control character, DEL or unpaired surrogate. Every value is a bound parameter.
- A page checks at most 2,000 candidates in batches of at most 200 and ends within 2,000 ms.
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

- **Local snapshot.** Everything a page reads from the database shares one SQLite read snapshot
  and one database `evaluatedAt`. The trusted `context` and `sessionBinding` you pass are
  application facts, not database state: context used for authority must come from your own
  trusted request path.
- **Live traversal.** Pages are independent snapshots. Inserts, deletes and changed sort values
  between pages can repeat or omit items across a traversal; no multi-page snapshot is promised.
  Every returned item was allowed at its own page's snapshot, not later. A grant, revocation or
  expiry does not restart a traversal; a changed effective policy (including a tenant custom
  role), query definition, filter set, context or session binding does
  (`CURSOR_STALE_RESTART`). Invalidate cursors after a session security change by changing
  `sessionBinding`.
- **Bounded progress.** A page can be empty and not exhausted: continue with `nextCursor` until
  `exhausted` is `true`. `completion: "budget_limited"` means the 2,000-candidate cap stopped the
  page. There are no totals and no counts.
- **Fail closed.** A timeout, a refused lease, schema drift, a value outside the storage profile, a
  source row without managed sharing state, or an ineligible or expired actor answers
  `QUERY_UNAVAILABLE` with no partial page. A candidate is returned only when the canonical check
  allows it. It is skipped when the check denies it (an explicit deny or no grant) or when no
  binding can be built from its stored state, such as a membership whose role is no longer
  mapped (a retired custom role): that is the canonical denial, exactly as `authorize()` denies
  the resource and `listAccessible()` skips it. A check Core cannot make for the actor (an
  assignment with an unknown or mis-scoped role) or an answer outside Core's valid decisions makes
  the page `QUERY_UNAVAILABLE`. No deadline here is a hard real-time guarantee.

`disclosable: true` is an attestation, not a protection: every subject who may run the query and
receive this action's resources may learn the filtered and sorted column values by inference,
through which items a filter returns and in what order. Register a separate query (or action)
where audiences differ. Rolebook does not infer field permissions.

### Storage profile

The database must be UTF-8 and in WAL mode (the worker executor checks both). Registered columns
must be declared `INTEGER` for `integer` and `boolean` and `TEXT` for `string`, as ordinary
columns (not generated); the tenant and ID columns must be `TEXT NOT NULL`, the adapter's own
binary-collated `(tenant, id)` key. Every fetched value is checked by its storage class: an
`integer` must be an INTEGER in the JavaScript safe-integer range, a `boolean` an INTEGER that is
exactly `0` or `1`, and a `string` TEXT. A REAL, a BLOB, TEXT in an INTEGER column or any other
value makes the page unavailable; nothing is coerced. Strings compare and sort with
`COLLATE BINARY`, which in a UTF-8 database is code point order, whatever collation a column
declares. Native UUID or other non-TEXT source keys are not supported. Migrations must enforce
the declared types, `unique (tenant, id)` and exactly one row per initialized resource: rows a
filter excludes are never read and so never validated, and `CHECK` expressions are not proven.

### Indexes

Indexes are a deployment prerequisite for performance, never for correctness. A page orders
candidates by an explicit null rank, then the sort value in the declared direction, then the ID
ascending. The null rank is `(column IS NOT NULL)` for `nulls: "first"` and `(column IS NULL)`
for `nulls: "last"`, both ascending. Each query needs one index in that order, with binary text
collation, for example for `sort: { column: "rank", direction: "asc", nulls: "last" }`:

```sql
CREATE INDEX document_by_rank ON document (tenant_id, (rank IS NULL), rank, id);
```

and for `nulls: "first"`, `(tenant_id, (rank IS NOT NULL), rank, id)`. For `direction: "desc"`
declare the value column `DESC` (the null rank and the ID stay ascending). For a `string` sort on
a column declared with another collation, add `COLLATE BINARY` to it in the index. Index the
registered filters your workload needs, and confirm with `EXPLAIN QUERY PLAN` that the page
statement uses the index without `USE TEMP B-TREE FOR ORDER BY`.

This first delivery does not provide HTTP exposure, effective-subject or all-action queries,
graph inheritance, ORM translation, application-column projection, multi-page frozen snapshots,
remote identity or libSQL query profiles, or native UUID source keys.

## Foreign keys must be enforced

SQLite ignores foreign keys unless each connection runs `PRAGMA foreign_keys = ON`. The live sharing tables use `ON DELETE CASCADE`. An application-table
`AFTER DELETE` trigger also clears live rows when the deleting connection has enforcement disabled. Every write transaction
the adapter opens (mutations, initialization, lifecycle methods) reads `PRAGMA foreign_keys` first
and throws `SqliteForeignKeysDisabledError` when it is off. The bun executor enables it by default,
and local libSQL connections enable it by default. The adapter cannot see other connections: every
connection that deletes or moves application resources must enable it too.

## Key changes go through the move seam

The live foreign keys are declared `ON UPDATE CASCADE`, and SQLite cannot alter a constraint in
place. Left alone, any `UPDATE` of an initialized resource's tenant or ID would carry its owner,
members, invitations, and idempotency records to the new key: an application tenant change would
hand source-tenant grants to the destination tenant. The migration therefore installs
`<prefix>_rolebook_key_guard`, a `BEFORE UPDATE OF tenant, id` trigger on the application table
that aborts with `SQLITE_CONSTRAINT_TRIGGER` ("the tenant or ID of a resource with sharing state
changes only through resourceMovedInTransaction") when the row's old key still has live sharing
rows. Rewriting the same key, updating other columns, and changing the key of a resource without
sharing state all still work. Unlike a foreign-key action, the trigger also fires on a connection
that left `foreign_keys` off; only a connection that disabled triggers through the C API
(`SQLITE_DBCONFIG_ENABLE_TRIGGER`) bypasses it. `REPLACE` conflict resolution deletes the row it
replaces. Keep foreign keys enabled for `REPLACE`, since SQLite fires delete triggers for its implicit deletes only with recursive triggers enabled.

`resourceMovedInTransaction()` re-keys sharing state explicitly, so it needs no bypass. For a
cross-tenant move it removes the source key's live rows before the application callback runs, which
lets the callback's `UPDATE` pass the guard with nothing to cascade, and afterwards re-attaches only
the owner, with its original `created_at` and `created_by`, at the destination.

## Migrations

SQLite has no procedural SQL, so migrations are a function rather than SQL files:
`applyResourceSharingMigrations(executor, descriptor)` validates and applies the schema in one
retried `BEGIN IMMEDIATE` transaction. SQLite DDL is transactional, so a failed check leaves the
database exactly as it was. `createResourceSharingMigrations(descriptor)` returns the DDL a fresh
database receives, one statement per step, for review and schema snapshots; do not run those
statements directly, because `CREATE TABLE IF NOT EXISTS` would silently reuse a drifted table.

In order, the runner:

1. Requires the application table to be an ordinary table in `main` with `TEXT` tenant and ID
   columns and the resource-version column. `table` must be one unqualified identifier: SQLite
   foreign keys cannot cross schemas, so the sharing tables are created beside it.
2. Binds `sharingTablePrefix` to this exact descriptor in `rolebook_sharing_descriptor_binding`. A
   prefix already bound to another descriptor is rejected, live tables are adopted only when their
   foreign key is exactly the expected one, and audit, lifecycle, or revision-floor residue requires
   its existing exact binding.
3. Reuses an existing unique, non-partial, BINARY-collated index on exactly `(tenant, id)` (an
   application primary key qualifies) or creates `<prefix>_rolebook_owner_resource_key`. A
   canonical-named index with another definition is rejected, and a NOCASE (or other) collation on
   either column fails the check: candidate paging and the foreign keys need BINARY.
4. Validates every existing sharing table and the key guard, adds `rolebook_sharing_revision
   INTEGER NOT NULL DEFAULT 0` to the application table when it is missing, adds
   `expected_sharing_revision INTEGER` to a lifecycle table from before that column existed,
   `expires_at INTEGER` to a member table and `membership_expires_at INTEGER` to an invitation
   table from before time-limited memberships, `created_at INTEGER` to an idempotency table from
   before pruning (and stamps every idempotency row still without one with the run's instant), creates any missing tables, lookup indexes, and the key guard, backfills a newly created
   revision-floor table, then validates everything again with the indexes, the key guard, and the
   added column required.

Declared collations are checked using a temporary partial index: the application table's
`(tenant, id)` key, and every TEXT column of each existing sharing table. A lookup index carries
its own collation and is checked with the index, but a comparison no lookup index serves (a
primary-key lookup, an invitation's token digest or recipient, a member's subject) uses the
column's declared collation, so a member table rebuilt with `subject_id TEXT COLLATE NOCASE`
behind a `COLLATE BINARY` lookup index would still match `VIEWER` to `viewer`; the probe rejects
it with `rolebook sharing table <name> column <column> must use BINARY collation`. `WHERE 0`
avoids filling the index, but SQLite still scans the table under the migration's write lock. After
all checks succeed, the registry stores the exact final definition of the application table and of
every sharing table, the descriptor, and a validation-version marker in its nullable
`collation_validation` column. Unchanged reruns skip the probes entirely; index and constraint
checks still run. A missing, malformed, outdated, or different cache value causes a fresh probe of
every table. Changing one table's definition causes a fresh probe of that table alone, even if the
change would not otherwise rebuild indexes, so adding an application column does not rescan the
sharing tables. Existing registries are upgraded transactionally, and a failed migration cannot
commit a new successful validation.

The cache trusts whoever can write the descriptor-binding table
(`rolebook_sharing_descriptor_binding`). That is no new authority: anyone with write access to it
can already rewrite the sharing tables directly. An adopted `collation_validation` column must be
nullable `TEXT` with no default, so a pre-planted default cannot become the first entry. To force a
full probe on the next run, clear the stored entry:

```sql
UPDATE rolebook_sharing_descriptor_binding SET collation_validation = NULL
WHERE sharing_table_prefix = 'project';
```

The entry is compared with the table's stored `CREATE TABLE` text in `sqlite_master`. Edits made
under `PRAGMA writable_schema` can leave that text out of step with the schema a connection has
loaded until it reopens; clear the entry after any such edit.

All sharing tables are `STRICT`. Timestamps are `INTEGER` milliseconds since the Unix epoch.

### Drift policy

Reruns verify existing objects and fail closed on drift instead of reusing them:

| Object | Checked through | Rejected when |
| --- | --- | --- |
| Table kind | `pragma_table_list` | it is a view or virtual table, or not `STRICT` |
| Columns | `pragma_table_info` | a required column is missing or has another declared type or nullability (a lifecycle table from before `expected_sharing_revision` existed, a member table from before `expires_at`, an invitation table from before `membership_expires_at`, an owner or audit table from before `incarnation_id`, or an idempotency table from before `created_at` gets the column added; an existing column of another type or `NOT NULL` is rejected) |
| Column collations | a temporary partial index over every TEXT column, read through `pragma_index_xinfo` | a TEXT column of a sharing table is declared with a collation other than BINARY (skipped while the cache vouches for the table's exact definition) |
| Primary key | `pragma_table_info` (`pk`) | the key columns or their order differ |
| Lookup indexes | `pragma_index_list`, `pragma_index_xinfo` | an index exists with other columns, order, uniqueness, collation, sort direction, a partial predicate, or an expression (missing indexes are created) |
| Recipient check | the stored `CREATE TABLE` sql in `sqlite_master` | the normalized text does not contain the generated `CHECK` (whitespace and case are ignored) |
| Live foreign keys | `pragma_foreign_key_list` | there is not exactly one key touching `tenant_id`/`resource_id`, or it is not `(tenant_id, resource_id)` to `(tenant, id)` of the application table with `ON DELETE CASCADE ON UPDATE CASCADE` |
| Revision column | `pragma_table_info` | it is not `INTEGER NOT NULL` with a constant zero default (`0`, `'0'`, or `(0)`); expressions are never evaluated |
| Key guard and delete cleanup | the stored `CREATE TRIGGER` sql in `sqlite_master` | a trigger with its name is on another table or its normalized text differs from the generated one (a missing guard is created) |

SQLite cannot alter a constraint in place, so repairing drift means rebuilding the table the
documented SQLite way (create, copy, drop, rename) before rerunning. That procedure drops and
recreates the triggers that read the table, and both resource triggers reference the live sharing tables. Drop
`<prefix>_rolebook_key_guard` and `<prefix>_rolebook_delete_cleanup` first, in the same transaction as the rebuild. SQLite with
`legacy_alter_table` off (bun on Linux and libSQL ship it off; the system SQLite bun uses on macOS
has it on) otherwise refuses the final rename while the guard names the dropped table. Renaming a
sharing table instead rewrites the guard (or, with the legacy behavior, leaves it naming a table
that no longer exists), and rebuilding the application table drops the guard with the old table. In
every case the next `applyResourceSharingMigrations()` restores the generated guard or rejects the
drifted one; until it runs, deletions through the adapter refuse to start and nothing guards key
changes, so rerun it right after the repair. Every check reads pragmas with an explicit `main`
schema, so a `TEMP` object cannot shadow the inspected table. The catalog does not report
foreign-key deferrability; a `DEFERRABLE INITIALLY DEFERRED` key is still enforced at commit.

### Rollback

`applyResourceSharingRollbackMigrations(executor, descriptor, options)` checks the retained
descriptor registry and then drops sharing-owned state in one transaction:
`createResourceSharingRollbackMigrations(descriptor, options)` lists those steps with their data
loss: the resource triggers first (it reads the live tables, so it would fail every key change once they are
gone), then the revision-floor, lifecycle, idempotency, invitation, member, and owner tables. A
descriptor that reuses another table's prefix is rejected, as is missing registry provenance while
sharing tables remain. Audit history is kept unless `{ dropAudit: true }`; the registry row is
always kept, so retained audit history can never be rebound to another table. The application's
revision column and `(tenant, id)` index are never dropped. A default rollback followed by a
migration for that exact descriptor is supported and preserves audit history. Freeze sharing writes,
export owner, member, invitation, audit, lifecycle, idempotency, and revision-floor data, restore
the old store, and verify access-list parity before running it.

### Upgrading to time-limited memberships

Rerunning `applyResourceSharingMigrations()` adds two nullable columns in place, with
`ALTER TABLE ... ADD COLUMN`, and the check after the run requires them:

| Table | Column | Meaning |
| --- | --- | --- |
| `<prefix>_rolebook_member` | `expires_at INTEGER` | epoch milliseconds at which the membership stops granting; `NULL` is permanent |
| `<prefix>_rolebook_invitation` | `membership_expires_at INTEGER` | the `expires_at` the membership created by accepting the invitation receives; `NULL` is permanent |

Existing rows read `NULL`, so every membership and invitation from before the upgrade stays
permanent. A column already present with another type, or declared `NOT NULL`, is rejected before
any DDL. Nothing is rebuilt, and the migration step names are unchanged. Until the rerun, reads and
writes through this release fail on the missing columns.

Do not issue expiring grants or invitations until every instance runs this release: older code
ignores the new columns and reads an expiring membership as permanent. Before rolling code back to
a release without expiry, revoke or make permanent every expiring membership (`changeRole` with
`expiresAt: null`) and revoke every invitation that carries a `membership_expires_at`.

### Upgrading to incarnation identifiers

Rerunning `applyResourceSharingMigrations()` adds `incarnation_id TEXT` to the owner and audit
tables with `ALTER TABLE ... ADD COLUMN` and creates the
`<prefix>_rolebook_audit_incarnation_idx` index on
`(tenant_id, resource_id, incarnation_id, occurred_at DESC)`. In the same transaction it gives every
owner row without one an identifier (`lower(hex(randomblob(16)))`) and, in the run that adds the
audit column, attributes the history written before the upgrade to the resource live under its
key at that moment: `UPDATE ... SET incarnation_id = (SELECT incarnation_id FROM owner ...)`, but
only for the rows of that resource as the lifecycle events of the time delimit it, those at or
after the key's latest `resource.initialized` (when it has one) and after its latest
`resource.deleted` (when it has one). Rows of an earlier incarnation and rows of keys with no live
owner stay `NULL` and are never listed. The audit backfill runs only once,
because a later run would hand a dead key's history to a resource re-created there since; the owner
backfill runs on every rerun. SQLite cannot add `NOT NULL` to an existing column, so the column is
nullable on every install and a `NULL` owner identifier is read as a schema error (see
[Audit history](#audit-history)). A column already present with another type, or declared
`NOT NULL`, is rejected before any DDL.

History written before the upgrade is attributed by the lifecycle events of the time, so it
carries their limits: a resource that was deleted and re-created before the upgrade within the
same millisecond as the deletion, or whose earlier history predates lifecycle events, can still
show earlier events. History written after the upgrade is split by identifier alone.

Until every instance runs this release, an older instance writes owner rows and audit rows
without an identifier. Its audit rows are never listed. An owner row without one makes the list
reads throw `SqliteSharingRowError` and is left out of a snapshot's `incarnationId`; the next
sharing write through this release on that key gives it an identifier with an `UPDATE` in its own
transaction before stamping its event, and a rerun of the migration gives every remaining one an
identifier. Rerun it once the rollout completes. Rolling code back is safe: an older release
ignores both columns.

### Upgrading to the key guard and revision floors

Rerunning `applyResourceSharingMigrations()` installs the delete cleanup trigger, which removes live sharing rows even when the deleting connection has foreign keys disabled. On an existing install it also creates the key guard and the
revision-floor table and adds the lifecycle `expected_sharing_revision` column in its one
transaction; nothing is rebuilt. Rerun it before serving with this release, and on every deploy or
upgrade: the runner validates and upgrades the schema in place each time, so there is no list of
applied steps that a later release's changes could be skipped from. Until it has run, writes
through this adapter fail on the missing revision-floor table, the lifecycle seams fail on the
missing column, and deletions refuse to start without the key guard. After the upgrade, application code that changes
the tenant or ID of an initialized resource directly fails: move it through
`resourceMovedInTransaction()`. An earlier adapter's cross-tenant move relied on the cascade and
fails closed against the guard.

The adapter keeps the highest sharing revision each `(tenant, resource)` key has held in
`<prefix>_rolebook_revision_floor`. That table has no foreign key, so a row outlives a deletion, a
move, or a direct application `DELETE`. Every revision the adapter writes lands above the key's
floor and raises it, so initializing a resource under a key that held an earlier resource starts it
one past every revision that resource held. A mutation authorized against the old resource then
conflicts instead of applying to the new one when the application reuses the ID and version. The
closing increment also requires the resource to be initialized, which covers a re-created row that
no one has initialized yet. A key that never held a resource still starts at `0`, and each mutation
still adds exactly one. The migration creates the table once and backfills it from every
initialized resource's current revision; revisions of resources deleted before the upgrade are
unknown, so a stale request already in flight across the upgrade is not covered. The table grows by
one row per key ever initialized. Do not prune it: a pruned key can repeat old revisions. A floor at
SQLite's largest INTEGER (`9223372036854775807`) has no successor: a resource re-created under that
key cannot be initialized (initialization throws `SqliteLifecycleConflictError` and writes nothing,
see [Initialization](#initialization-lifecycle-and-invitations)), the uninitialized row accepts no
mutation or lifecycle deletion authorized at the column default, and the key is spent.

## Concurrency model

SQLite has one writer per database file. Every sharing mutation, initialization, and lifecycle
transaction runs in `BEGIN IMMEDIATE`, which takes the write lock before the first statement and
holds it to commit. Inside it the adapter re-reads the resource row and compares the expected
resource version and sharing revision, runs the identity fences against the authoritative rows,
writes, increments the revision with an exact compare (`CAST(revision AS TEXT) = ?`), records the
idempotency key and command fingerprint, and appends the audit event. No other connection or process
can commit in between, so there are no row locks to take: the write lock is a stronger fence than
PostgreSQL's `SERIALIZABLE` plus `FOR SHARE`.

`SQLITE_BUSY` (and its extended codes, plus `SQLITE_LOCKED_SHAREDCACHE` for shared-cache table
locks) means another connection holds the lock. A plain `SQLITE_LOCKED` is not retried: outside
shared cache it reports a conflict within one connection, which waiting cannot resolve. The adapter retries the whole unit of work the way
`withSerializableRetry` retries `40001`/`40P01`: `busyRetry.attempts` (default 10, at most 100,
including the first) with capped, fully jittered backoff of 0 to `min(100, 5 × 2^(retry − 1))` ms.
`backoffMs(retry)` replaces the schedule (0 to 1000 ms) and `wait(milliseconds)` the timer.
`isRetryableBusyError()` recognizes bun:sqlite, better-sqlite3, libSQL, and node:sqlite error
shapes. Retries are safe because every mutation is idempotent: a replay with the same key and
fingerprint returns `already_applied`, and a different command under the same key conflicts. A
mutation commits completely or not at all: once its handler has started writing, any outcome other
than `applied` (`not_found` when an update matches more than one drifted row, `conflict` when the
closing revision increment matches none) rolls the whole transaction back before it is reported.
The one exception is a transfer to the current owner, which commits only its idempotency record
and returns `already_applied`.

Reads (`readAccess`, `readAccessBatch`) run in a deferred transaction: in WAL mode that is one
consistent snapshot of the identity fence, resource, owner, and memberships, it never blocks a
writer, and since writers are serialized it observes a single commit point.

Limits of this model:

- Throughput is bounded by one writer per file. Writers queue on the lock; keep transactions short
  and keep slow work (network calls, token delivery) outside them.
- The identity fence holds only for identity tables in the same database file, or in a schema
  `ATTACH`ed on every writing connection (fence tables may be schema-qualified). A remote identity
  API cannot be fenced; use subject invitations there, as with PostgreSQL.
- The fence covers writers that use transactions on the same file. A connection on another file
  copy, a backup restore, or a sync engine that rewrites rows outside SQLite's locking is not
  serialized.
- libSQL embedded replicas read locally and can lag the primary. A lagging replica can still show a
  revoked membership. For immediate revocation, use an authorization service that reads the
  authoritative database directly. The executor has no sync operation. Never retain its client.
- The "database clock" is the clock of the host running SQLite.
- File databases must be in WAL mode (see above); rollback-journal modes are refused.

## Strict listing pages

`listAccess()` and `listAccessible()` read every page through the worker executor
(`createBunSqliteQueryExecutor` over a file-backed WAL database; see `@rolebook/sharing`, "One
consistent snapshot per page"): first a bounded clock-only lease that reads `evaluatedAt` and
finishes, then one read-only `BEGIN DEFERRED` data lease (`PRAGMA query_only`) holding the file
snapshot for the identity, eligibility evidence, versioned policy state, candidate and hydration
reads, and a seal statement that reads the database clock once and reports lifetime and expiry
separately. Both leases run inside the page's 2 s lifetime; the lease cap stays 2 s.

- **Capability.** Only the worker executor; `createBunSqliteExecutor`, the libSQL executor and an
  in-memory database answer `capability_missing`. The worker pool never queues a lease: when every
  worker is busy a page is refused at once (`snapshot_unavailable`), below the 32-page runner limit,
  so size `maxConnections` for the concurrent listings you expect.
- **Identity.** `pageIdentity` (`SqlitePageIdentity`) with
  `createSqliteLocalIdentityProjection().identity`, as on PostgreSQL, or a bracketed identity.
- **Eligibility.** Strict pages read `SqliteEligibilityEvidence` through `readEligibleSubjects`;
  `createSqliteMembershipEligibilityFence()` and the local projection carry their own (judged at
  `evaluatedAt`, never the later database clock). A custom fence needs an explicit
  `readEligibleSubjects`, or pages answer `identity_evidence_missing`.
- **Policy.** `createSqlitePolicyStore()` on the same worker executor; anything else is
  `policy_evidence_missing`.
- **Time.** The database clock only; stored expiries must be exact INTEGER milliseconds within the
  `Date` range, past rows included, or the page is `snapshot_unavailable`.
- **Cost.** Two leases per attempt. Measured worst case (2,000 denied candidates, file WAL on an
  external APFS volume, Apple M1 Max; `docs/measurements/access-page-consistency-2026-11.md`): 69
  worker statements at limit 1 and up to about 0.13 s; a concurrent writer on another connection
  stayed under 2 ms. `bun run bench:strict-page` reproduces it.

## Reads and candidate cursors

For authorization and accessible-resource reads, pass `requestingPrincipals` (the subject, then
its teams) to `readAccess()` or `readAccessBatch()`. The member query is then restricted to the
exact `(subject_type, subject_id)` pairs, compared as row values against one JSON array of
`[type, id]` pairs read with `json_each(?)`, so a type from one principal never pairs with an ID
from another. A malformed principal list yields an empty read. Omitting the field returns the full
membership snapshot for management consumers. `listCandidates()` takes `principals` (1 to 65
references, else `RangeError`), matches owner and member rows the same way, and returns each
resource once in one cursor order however many principals, memberships, or hints reach it. Batch
reads bind the bounded ID list as one JSON array parameter read with `json_each(?)`.

Candidate cursors are adapter-owned, tenant-scoped, and ordered by the application's ID column with
`COLLATE BINARY`, both in `ORDER BY` and in the cursor comparison. Resource IDs are text only (there
is no UUID column type). BINARY compares stored bytes, so the order is UTF-8 byte order in a UTF-8
database and UTF-16 byte order in a UTF-16 one; either way it is stable across pages. A supplied
cursor must be a non-empty string of at most 128 characters, or `listCandidates()` throws
`InvalidSqliteCursorError` (`code: "INVALID_CURSOR"`, a subclass of `InvalidCursorError` and
`RangeError`) before any SQL runs.

IDs that cannot be issued as cursors are filtered in SQL before ordering and pagination, including
the lookahead row, so one unrepresentable application row cannot block paging: values that are not
`TEXT` (a non-STRICT application table can hold a blob or integer in a TEXT column), empty IDs, and
IDs longer than 128 JavaScript UTF-16 code units. SQLite's `length()` counts characters, so the unit
count is derived from the bytes: in a UTF-8 database every non-continuation byte starts a code
point and every four-byte lead byte adds a second unit, read from `hex()` one byte position at a
time through a recursive CTE so no match can straddle two bytes; in a UTF-16 database units are
bytes divided by two. IDs of at most 128 bytes are accepted and IDs over 384 bytes (three bytes per
unit at most) rejected without
the exact count. Returned IDs are still validated defensively: an executor returning an unusable ID
throws `TypeError`. The count is exact for valid UTF-8, which is all a JavaScript driver writes;
invalid byte sequences inserted through blob casts may be counted differently from how a driver
decodes them, in which case that defensive check fails the page closed.

The sharing revision is read back as exact text under the reserved alias
`__rolebook_sharing_revision` (an INTEGER above 2^53 does not survive a JavaScript number), so the
row passed to `resourceFromRow` carries that extra key. An INTEGER resource version is read back the
same way under `__rolebook_resource_version`, and the default version compare uses that text, so two
versions above 2^53 that round to one JavaScript number still differ. The alias is `NULL` for every
other storage class, and TEXT and REAL versions read from the column exactly as before. A custom
`resourceVersion` callback over an INTEGER column should read the alias too. The increment refuses
to pass SQLite's largest INTEGER rather than overflow into REAL.

No read uses `*`, so every value is keyed by a name written in the statement itself, whatever
column metadata a driver reports or caches. A driver that names `*` columns from an earlier
preparation, as bun's `Database.query()` cache does after an `ALTER TABLE`, would otherwise put
one column's value under another column's name, and a conditional deny would read the wrong
fact. Owner, member, and invitation rows are read through fixed column lists. Without
`resourceColumns`, an application-table read first lists the table's current columns from
`pragma_table_xinfo` in the same transaction, and then selects each one as `"name" AS "name"`
(generated columns included, as `*` includes them; a column named like one of the reserved
aliases is left out). That costs one catalog read per application-table read. As with PostgreSQL,
list the columns your callbacks read in `resourceColumns` to skip it and avoid reading wide rows;
names must be single unquoted identifiers and are validated when the adapter is created.

### Membership expiry

A membership at or past its `expires_at` grants nothing. `readAccess()` and `readAccessBatch()`,
projected or not, return only rows with `expires_at IS NULL OR expires_at > ?`, where the parameter
is `epochMilliseconds(clock?.now() ?? new Date())`: the adapter's `clock` option when one is set,
otherwise the clock of the process running the adapter (not SQLite's `'now'`, which the invitation
consumption below uses). It is computed once per statement, so every row of one read is compared
with the same instant. The module re-checks expiry with its own clock, so a membership is gone as
soon as either clock reaches `expires_at`; pass the same `clock` to `createSharing()` so the two
agree. `listCandidates()` does not filter expiry; the module confirms every
candidate through `readAccessBatch()`, where an expired membership drops out. When the core passes
`memberRoles`, `listCandidates()` keeps only member rows with one of those roles, and the tenant-wide
path keeps only resources with an ownership row. These are pre-filters: the module still confirms
every candidate through `readAccessBatch()`.

Writes use the same instant rule under `BEGIN IMMEDIATE`:

- `grantRole` and invitation acceptance insert with `ON CONFLICT ... DO UPDATE SET role, expires_at,
  created_at, created_by_type, created_by_id ... WHERE membership.expires_at IS NOT NULL AND
  membership.expires_at <= ?`. An expired row is replaced in full; a live row is left as it is and
  the upsert returns no row, which `grantRole` reports as `member_exists` and acceptance leaves
  unchanged. Both executors return the `RETURNING` row for an insert or a replacement and none for
  a skipped conflict, so the adapter decides on rows, never on a driver's changed-row count.
- `changeRole` sets `expires_at = CASE WHEN ? THEN ? ELSE expires_at END`: an absent expiry keeps
  the stored one, a `Date` replaces it, `null` clears it. It applies to an expired row too, which is
  how an expired member is reinstated.
- `revokeMember` deletes the row whether or not it has expired, so expired rows can be cleaned up.
- `issueInvitation` stores `membership_expires_at`; consumption reads it back in its `RETURNING`
  clause and writes it onto the member row. A stored value that does not decode refuses the
  acceptance (`invitation_unavailable`) and rolls it back rather than grant a permanent membership.
- An ownership transfer's former-owner membership is permanent: its upsert sets
  `expires_at = NULL`.

A non-`NULL` `expires_at` or `membership_expires_at` that does not decode fails its row closed, so
the read answers as if the resource, or the invitation, were absent.

### Pending invitations

`listPendingInvitations({ tenantId, resourceId })` reads the invitation table through its fixed
column list:

```sql
SELECT <invitation columns> FROM <prefix>_rolebook_invitation
WHERE tenant_id = ? AND resource_id = ? AND consumed_at IS NULL AND revoked_at IS NULL
ORDER BY created_at, invitation_id
```

It returns complete, frozen `SharingInvitation` records (token digest included; `describeAccess()`
strips it) and includes invitations whose own expiry has passed, because the module filters
expiry with its clock. A missing resource or another tenant's key answers an empty list. One row
that does not decode throws `SqliteSharingRowError` rather than return part of the list or an empty
one, so damaged storage never reads as "no pending invitations" while some are still acceptable. The primary key
`(tenant_id, resource_id, invitation_id)` serves the scan. With `incarnationId`, the owner row is read in the
same deferred snapshot and the answer is `undefined` unless that incarnation is live (see
[Audit history](#audit-history)).

### Pruning settled records

`pruneSettledRecords()` implements the contract described in the `@rolebook/sharing` README. Each
record kind is deleted in its own `BEGIN IMMEDIATE` transaction, which serializes it with every
adapter write, at most `limit` rows ordered by `created_at`. Idempotency records are pruned by their
`created_at`; invitations when `consumed_at`, `revoked_at`, or `expires_at` is before the cutoff.
The cutoff is read once per call from the configured `clock`, or the process clock.

The idempotency table gains a nullable `created_at INTEGER` (epoch milliseconds) through the
upgrade-column pass, with the indexes `<prefix>_rolebook_idempotency_created_idx` on `(created_at)`
and `<prefix>_rolebook_idempotency_tenant_idx` on `(tenant_id, created_at)`. SQLite adds a
column in place, so every `applyResourceSharingMigrations()` run stamps the rows still without one
with the run's instant: rows from before the upgrade, and rows an older instance writes during a
rolling upgrade. A row without `created_at` is never pruned. Pruning idempotency records on a
schema without the column throws `RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`, an `Error`, not a
`RangeError`) before deleting anything. The backfill stamps with the process clock, not an adapter
`clock`, so "none becomes prunable before a full retention" holds for an adapter without a `clock`
(it prunes by the process clock too); a test `clock` set ahead of the process clock makes stamped
rows prunable that much sooner. Pruning idempotency records also throws it while either index is
missing or has another shape, rather than scanning and sorting the table under the write lock on
every batch, and when `created_at` is declared anything other than `INTEGER` (it stays nullable
for rolling upgrades): a `TEXT` column's affinity would convert the integer cutoff to text and
compare lexicographically, which can delete a record younger than the retention. Repair that type
drift explicitly by rebuilding the table as described under [Drift policy](#drift-policy), then
rerun `applyResourceSharingMigrations()`; a rerun rejects an incompatible type rather than
converting the column. Batches are chosen and deleted by each table's primary key, never
by `rowid`, which a column of that name added to the table would shadow. On the first upgrade
of an install that has never pruned, it rewrites every idempotency row and its index entry inside
the migration's `BEGIN IMMEDIATE` transaction, so writers wait (an older instance's busy retries
can run out) and the WAL grows by about the table and index size: run it in a quiet period. Run
`applyResourceSharingMigrations()` before serving with this release: every idempotency insert names
`created_at`, and fails on a table without it.

Batches are ordered by `created_at` alone, which the `created_at` index serves directly for an
all-tenants call and the `(tenant_id, created_at)` index for a tenant-scoped one, so neither sorts
the table (or the tenant's rows) again on every batch, and each row is then deleted by its primary
key. The
invitation delete filters on `consumed_at`, `revoked_at`, and `expires_at`, which no index covers,
so each batch scans the invitation table; run invitation pruning off-peak on large tables.

### Audit history

`listAuditEvents({ tenantId, resourceId, limit, cursor })` lists the audit events of the key's
current incarnation, newest first by `(occurred_at, event_id)` descending, a total order because
`(tenant_id, resource_id, event_id)` is the table's primary key. In one deferred snapshot it reads
the live owner row's `incarnation_id`, confirms the cursor's event (below), and reads `limit + 1`
rows to decide `exhausted`:

```sql
SELECT incarnation_id FROM <prefix>_rolebook_owner WHERE tenant_id = ? AND resource_id = ?;

SELECT <audit columns> FROM <prefix>_rolebook_audit
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?
  AND occurred_at <= ? AND (occurred_at < ? OR (occurred_at = ? AND event_id < ? COLLATE BINARY))
ORDER BY occurred_at DESC, event_id COLLATE BINARY DESC LIMIT ?
```

The `(tenant_id, resource_id, incarnation_id, occurred_at DESC)` index serves the page: the range
bound `occurred_at <= ?` in front of the exact two-clause keyset predicate lets SQLite search the
index from the cursor's instant instead of scanning the incarnation's history from the newest
event (the query plan is `SEARCH ... USING INDEX <prefix>_rolebook_audit_incarnation_idx
(tenant_id=? AND resource_id=? AND incarnation_id=? AND occurred_at<?)`). Ties on `occurred_at`
are ordered by `event_id` with `COLLATE BINARY`, which compares bytes: the byte order of the UTF-8
encoding in a UTF-8 database. The older `(tenant_id, resource_id, occurred_at DESC)` index stays
for applications that drain the table.

The internal audit reader, which `@rolebook/console-connector` uses for the console's audit reads, refuses a
database whose `PRAGMA encoding` is not `UTF-8`.

Audit rows outlive the resource, so the history is scoped by an explicit identifier rather than by
time. Every initialization mints a random `incarnation_id` for the owner row. An ownership transfer
rewrites the owner subject and `created_at` only, and a move carries the owner row, identifier
included, to the destination key, so the identifier lasts exactly as long as the resource. Every
audit row is stamped with the identifier of the owner row live in the transaction that writes it;
`resource.deleted` carries the identifier of the owner row it removes, read before the application
callback, and `resource.moved` the moved row's identifier under the source key. The listing returns
only rows stamped with the live owner's identifier, so a resource deleted and re-created under the
same ID (even within the same millisecond), one re-created after a move away, and one moved in over
an earlier occupant of the destination key each see only their own history, and no clock skew
between instances can move an event across the boundary. A key with no owner row answers an empty
exhausted page. An owner row whose `incarnation_id` is `NULL` (an owner written by an instance
still running an older release after the upgrade) throws `SqliteSharingRowError` until a sharing
write or `applyResourceSharingMigrations()` gives it one.

`readAccess()` and `readAccessBatch()` return the owner row's identifier as the snapshot's
`incarnationId`, and the module passes it back to `listAuditEvents()` and
`listPendingInvitations()`. With `incarnationId`, either list read checks the live owner row in
its own deferred snapshot and answers `undefined` when the key has no owner or a different
incarnation is live, so a deletion and re-creation between the authorization and the list read
cannot show the new resource's events or invitations to the earlier resource's inspector; the
module then denies. A cursor into another incarnation still throws `InvalidSqliteAuditCursorError`.
Without `incarnationId` (a direct call), the TypeScript overloads of `SqliteSharingAdapter` promise
a page or a list.

The position predicate is present only with a cursor. The cursor is the last event's stored pair,
`JSON.stringify([occurred_at, event_id])`, with `occurred_at` the exact stored INTEGER (a bigint
from a safe-integer driver is converted only inside the safe range). The core module seals it
before a caller sees it; the adapter cursor itself is not secret but is checked strictly:

- `limit` must be an integer from 1 to `MAX_AUDIT_PAGE_LIMIT` (100), else `RangeError`.
- A cursor that is not a non-empty string of at most `MAX_AUDIT_CURSOR_LENGTH` (512) characters
  holding a JSON two-element array of a safe integer and an event ID (1 to
  `MAX_AUDIT_EVENT_ID_LENGTH`, 256, characters) throws `InvalidSqliteAuditCursorError` before any
  SQL runs.
- A well-formed cursor must name an event of this tenant and resource stamped with the live
  incarnation, checked in the same deferred snapshot as the page. A position issued for another
  tenant or resource, one naming no event, one of an earlier incarnation, and any cursor for a key
  with no owner row throw `InvalidSqliteAuditCursorError` too, rather than be read as a place in
  this history. A cursor dies with its anchor event: callers restart from the first page.

`InvalidSqliteAuditCursorError` is an `InvalidCursorError` and a `RangeError` with
`code: "INVALID_CURSOR"`. Events are decoded with the descriptor's `resourceType` (the table has
no type column) and returned frozen. Event IDs are read up to `MAX_AUDIT_EVENT_ID_LENGTH`
characters, wider than an opaque ID, so lifecycle events written before their IDs were bounded
(see [lifecycle event IDs](#initialization-lifecycle-and-invitations)) still read and page. A page
row that does not decode (an unknown action, half of a subject reference, an empty or over-long
ID), or a continuation cursor that cannot be represented within `MAX_AUDIT_CURSOR_LENGTH` (an ID
whose JSON escapes are too long, or an `occurred_at` outside the safe-integer range), throws
`SqliteSharingRowError` rather than end the history early. Only the rows of the returned page and
the last row's cursor are judged; the lookahead row is not decoded.

`SqliteSharingRowError` carries `code: "SQLITE_SHARING_ROW_INVALID"`, the unquoted `table` name,
and a `reason`. It is thrown by `listPendingInvitations()` and `listAuditEvents()` only;
`readAccess()` and `readAccessBatch()` keep failing a row closed as described above.

Writes are held to a stricter rule than reads: every audit row the adapter writes, through
`applyMutation()` or a lifecycle method, must have an event ID that passes `validAuditEventId` from
`@rolebook/sharing` (1 to `MAX_AUDIT_EVENT_ID_LENGTH` characters whose `JSON.stringify` form is at
most 448 characters, leaving room for the timestamp of a cursor), else the write throws
`RangeError` and its transaction rolls back, so no row the listing would refuse or could not page
past can be written through a direct adapter call.

**Legacy over-long event IDs.** A row written by an earlier release with an event ID longer than
`MAX_AUDIT_EVENT_ID_LENGTH` (only a lifecycle event with a very long idempotency key can have one)
makes every page that contains it throw `SqliteSharingRowError`. The remedy is a one-off rewrite of
such IDs to the digest form described under
[lifecycle event IDs](#initialization-lifecycle-and-invitations). SQLite has no built-in SHA-256,
so do it from a script: select `tenant_id, resource_id, action, event_id, idempotency_key` where
`length(event_id) > 128` (SQLite's `length()` counts characters, which is at most the UTF-16
count), keep the rows whose JavaScript `event_id.length` exceeds 256, compute
`` `${action}:${sha256hex(idempotency_key)}` `` for each, and `UPDATE <prefix>_rolebook_audit SET event_id = ? WHERE tenant_id = ? AND resource_id = ? AND
event_id = ?` for each row in one `BEGIN IMMEDIATE` transaction with sharing writes stopped.

## Initialization, lifecycle, and invitations

Create the application resource and call `initializeResourceInTransaction(transaction, input)` in
that same `BEGIN IMMEDIATE` transaction (use `withImmediateTransaction()` or
`asImmediateSqliteTransaction()` for a transaction your driver opened with `BEGIN IMMEDIATE`).
`initializeResource()` opens its own transaction for existing resources. Both verify the actor and
intended owner through the eligibility fence; retrying with the same owner returns
`already_initialized`, a different owner `owner_mismatch`. A key whose revision floor has reached
SQLite's largest INTEGER (see [revision floors](#upgrading-to-the-key-guard-and-revision-floors))
has no revision left to start a new generation at: initialization throws
`SqliteLifecycleConflictError` before it writes the owner row, rather than committing an owner at
a revision the earlier generation already held. A transaction the adapter or
`withLifecycleTransaction()` opened is marked rollback-only, so the application row created
alongside rolls back even if the error is caught; in a transaction the application opened itself
the error is the only signal, and nothing of the initialization is left in it to commit.

Teams never own a resource. `groupSubjectTypes` (default `["team"]`) names the group subject types:
initialization with a group owner returns `group_owner` before any read or write, and an ownership
transfer to one is rejected with `group_owner`. Keep `groupSubjectTypes` equal to the `teamType` given to
`withTeams()`. It is the first, cheaper layer; the second is the eligibility fence, which receives
`ownerCandidates` (the intended owner on initialization, the recipient of a transfer, a move's
retained owner) and, as a team-aware eligibility fence does, refuses any team listed there. A team therefore cannot
own a resource through a direct adapter call even when `groupSubjectTypes` is misconfigured, as
long as the team-aware fence is configured. When identity is wrapped with `withTeams()` from
`@rolebook/teams`, configure team-aware `lockEligibleSubjects` (a team grant target must be a team
of the tenant, and a team listed in `ownerCandidates` is refused) and `revalidateAuthorizationFacts` (every `rolebook.teams.team-member.v1` fact must
still match a team-membership row, and every `rolebook.teams.team-set.v1` fact must equal
`encodeTeamSet()` of the subject's teams read again in the transaction, returning `"conflict"` when
it does not) that read your team tables inside the adapter's transaction. Membership facts whose
subject has no team-set fact must be refused. `BEGIN IMMEDIATE` holds the write lock, so that read
sees every committed team join and none can commit before the mutation does.
`@rolebook/teams` ships these fences for PostgreSQL only; the
[teams contract suite](../teams/tests/sqlite-contract.integration.test.ts) shows SQLite equivalents. Without a fact
fence, every mutation by a principal `withTeams()` resolved fails closed with
`identity_ineligible` (each one carries its team-set fact), and the adapter warns once.

`revalidateAuthorizationFacts` runs under the write lock, after the eligibility fence, and its
answer decides the mutation. `true` alone lets it proceed. `"conflict"` reports facts that changed
in a way the mutation must be authorized again for, such as a team the actor joined after
preflight: the adapter rolls the transaction back with nothing written and returns `conflict`, and
the sharing module resolves the principal again and retries. Any other answer returns
`identity_ineligible`. The lifecycle methods do not call this fence.

`resourceDeleted()` and `resourceMoved()` return `unsupported`. For application-owned deletes and
moves, use `withLifecycleTransaction()` and the matching `...InTransaction()` method; the semantics
match the PostgreSQL adapter exactly. A lifecycle record is keyed by tenant, resource, operation,
and idempotency key, and bound both to the command's fingerprint and to the sharing revision the
command was authorized against (`expectedSharingRevision`, stored as an exact INTEGER). A retry
with the same key, fingerprint, and revision returns `already_applied` without touching anything,
even after the application has re-created the resource under the same ID and version; the same key
and fingerprint authorized against that re-created resource conflicts instead of replaying as
applied, because a re-created key never repeats a sharing revision (see the revision floor above),
so the new generation's owner and grants stay live. Reusing the key for a different fingerprint
conflicts as before. Records written before the revision was stored (`NULL` after the upgrade)
replay by fingerprint alone only while the row the command removed is still absent from the
source tenant; once a row exists under that key again (a re-created resource, or a same-tenant
move, whose row stays) they conflict, because such a record cannot tell which generation a retry
belongs to. After the application callback starts, a non-`applied` result
or any failed postcondition throws `SqliteLifecycleConflictError` and marks the transaction
rollback-only, so it rolls back even if the caller catches the error; the same holds for any
exception the callback throws, including non-Error values. A cross-tenant move keeps only the
destination-eligible owner and drops source-tenant memberships, invitations, and idempotency rows
(see [Key changes go through the move seam](#key-changes-go-through-the-move-seam)); any of them the
callback writes at the destination fails the move. A move whose source row is already gone while the
destination tenant holds the ID (the application changed the key before calling the seam) throws
and rolls back rather than returning `not_found`. A deletion also requires, before its identity
fence, that the row is an initialized resource or a first generation: a row re-created under a key
that holds a revision floor (an earlier generation lived there) and not yet initialized sits at the
column-default revision with no owner, which is exactly what a deletion authorized against the
never-mutated earlier generation expects, so such a deletion returns `conflict` instead of removing
the replacement, under a fresh idempotency key as much as a reused one. A key with no floor row
never held an initialized resource, so a first generation nobody initialized may still be deleted
through the seam; that deletion records a floor, after which the key is protected like any other.
Mutations and moves need no such check, since their owner-row compare-and-increment and owner read
already require an initialized resource. A deletion then checks that the key guard is exactly as
generated, and after the callback verifies that none of the resource's live sharing rows survive
it; with the guard in place a callback that re-keys the row instead of deleting it fails on the
guard. Callbacks should decide on `RETURNING` rows rather than change counts (see the executor
contract).

A deletion appends a `resource.deleted` audit event and a move a `resource.moved` one. Lifecycle
idempotency keys are not length-checked, so the event ID is `resource.deleted:<key>` (or
`resource.moved:<key>`) when that string is at most `MAX_OPAQUE_ID_LENGTH` (128) characters, and
otherwise the prefix followed by the SHA-256 hex digest of the key's UTF-8 bytes
(`resource.deleted:<64 hex characters>`). A key that is itself 64 lowercase hex characters takes
the digest form too, so a readable ID can never equal the digest ID of another key, and so does a
readable form that fails `validAuditEventId` (one whose JSON escapes leave no room for a cursor). The rule is
deterministic, so a replay yields the same ID, and short keys keep the readable form existing rows
already hold. `resource.initialized` events use a random UUID. Each event is stamped with the
incarnation it belongs to (see [Audit history](#audit-history)).

Only invitation token digests are stored. Consumption is one conditional `UPDATE ... RETURNING`
(unconsumed, unrevoked, matching digest and recipient, unexpired) followed by membership creation in
the same transaction. Expiry is compared with the database clock inside that statement (`'now'` is
fixed for the whole statement), so time spent waiting for the write lock or identity checks cannot
extend a token's validity. Deterministic tests may pass a `clock`; use the same one for
`createSharing()`. Membership expiry follows its own rule (see
[Membership expiry](#membership-expiry)).

`createSqliteEmailInvitationRecipientFence()` reads membership and the user's email and
verification flag (the integer 1, as Better Auth stores SQLite booleans) under the write lock. Its
`lower_trim` normalization uses SQLite's `lower(trim(...))`, and SQLite's `lower()` folds only ASCII
letters: store addresses normalized, or use `exact`, when they may contain other letters.

Every shipped fence (membership, workspace-role facts, email recipients) matches identity rows in
SQL and then compares the columns it matched on, read back as text, with the requested tenant,
subject ID, membership ID, role, and address in JavaScript, exactly. The migration's collation
probe covers the sharing tables, not the application's identity tables, and SQL `=` compares with
the identity column's own collation and affinity: a `TEXT COLLATE NOCASE` column also matches
another spelling of a value, and an INTEGER column another input form of it, so a membership
reassigned from `bob` to the distinct subject `BOB` after preflight would otherwise still satisfy
the fence for `bob` and carry `bob`'s stale role fact. A row with another spelling, a second
matching row (the membership fence now requires exactly one, as the PostgreSQL fence does), a
`NULL`, or a non-string value fails closed, so identity columns must hold the canonical spelling
the identity adapter reports. Under `lower_trim` the database normalizes the requested address
as well, in a CTE the statement reads, and the two normalized forms are compared; the address is
therefore the first bound parameter of that statement.

## Differences from `@rolebook/sharing-postgres`

| Guarantee | PostgreSQL | SQLite |
| --- | --- | --- |
| Mutation isolation | `SERIALIZABLE` plus `FOR UPDATE`/`FOR SHARE` row locks | `BEGIN IMMEDIATE`: one database-wide writer |
| Retried errors | `40001`, `40P01`; default 3 attempts, 50 ms cap | `SQLITE_BUSY*`, `SQLITE_LOCKED_SHAREDCACHE`; default 10 attempts, 100 ms cap |
| Journal mode | n/a | WAL required for file databases |
| Remote server | supported | refused: `createLibsqlExecutor()` accepts local clients only |
| Read snapshot | `SERIALIZABLE` read transaction | deferred (WAL snapshot) transaction |
| Invitation expiry clock | `clock_timestamp()` on the database server | `'now'` on the SQLite host |
| Membership expiry clock | `clock_timestamp()` on the database server | the adapter process's clock, bound as a parameter |
| Resource ID types | `text` or `uuid` | `TEXT` only, BINARY collation |
| Timestamps | `timestamptz` | `INTEGER` epoch milliseconds |
| Migrations | SQL with `DO` blocks for your migration tool | `applyResourceSharingMigrations()` runner; DDL listed for review |
| Deploy order for idempotency `created_at` | either order without a configured `clock` (the column default stamps rows) | migrate before serving: every insert names the column |
| Legacy upgrades | delete-only FK, lifecycle-fingerprint, lifecycle expected-revision, expiry-column, and idempotency `created_at` upgrades | the lifecycle expected-revision, the member and invitation expiry columns, and the idempotency `created_at` are added in place; rebuild other drifted tables |
| Key changes outside a move | refused by `ON UPDATE RESTRICT` live keys (`23001`) | refused by the key guard trigger (`SQLITE_CONSTRAINT_TRIGGER`) |
| Foreign keys | always enforced | per connection; writes refuse to run without them |
| Application table | optionally schema-qualified | one unqualified table in `main` |
| `lower_trim` email | Unicode-aware `LOWER` | ASCII-only `lower()` |
| Replicas | n/a | libSQL embedded replicas may serve stale reads |

Most of the two packages' source is mirrored file for file (`protected-authority.ts`,
`mutation-journal.ts`, `managed-*.ts`, `mutations.ts`, `rows.ts`, `policy-store.ts` and others),
so a fix in one usually needs the same fix in the other. The list of mirrored files and the known
differences in their control flow is in
[`../sharing-postgres/ADAPTER_PARITY.md`](../sharing-postgres/ADAPTER_PARITY.md).

## Test coverage

| Behavior | Suite |
| --- | --- |
| The full reusable sharing security contract on bun:sqlite | [Contract](tests/contract.integration.test.ts) |
| The Teams contract, group-owner refusal, and multi-principal listing on bun:sqlite | [Teams](../teams/tests/sqlite-contract.integration.test.ts) |
| Row decoding: malformed recipients, partial invitation transitions, non-finite numbers, membership expiries, audit events | [Rows](tests/rows.test.ts) |
| SQL shape, fences, retry/backoff, cursor and projection rules | [Adapter unit tests](tests/adapter.test.ts) |
| Reruns, drift rejection for every catalog check, transactional failure | [Migration regressions](tests/migration-regression.integration.test.ts) |
| Registry-checked rollback, retained audit, reapplication | [Rollback](tests/migration-rollback.integration.test.ts) |
| Membership-delete races both ways, ownership transfer, invitation revoke versus consume with replay, duplicate delivery, and grants from separate processes, on a temp-file WAL database | [Concurrency](tests/concurrency.integration.test.ts) |
| WAL reads during a held write, delete-mode refusal, one command replayed from four processes | [Concurrency](tests/concurrency.integration.test.ts) |
| Database-clock expiry, exact revisions and INTEGER versions beyond 2^53, lifecycle rollback-only, UTF-16 unit counting at 128/129 units and both ends of the supplementary range, UTF-16 databases, both executors | [Integration](tests/sqlite.integration.test.ts) |
| Rows keyed by the current columns after an `ALTER TABLE` on another connection or the same one, through the adapter and both executors, inside and outside transactions, and through a driver that caches column names; remote libSQL refused | [Integration](tests/sqlite.integration.test.ts) |
| Key changes outside the move seam refused; a re-keying delete callback, a missing or altered key guard, a move after an early key change, and callback-written destination grants roll back | [Integration](tests/sqlite.integration.test.ts) |
| A re-created resource never repeats a revision of a deleted or moved resource with the same key; a mutation stopped after a write rolls back | [Integration](tests/sqlite.integration.test.ts) |
| Key guard and revision floors added to an existing install, backfilled once, and drift-checked | [Migration regressions](tests/migration-regression.integration.test.ts) |
| A NOCASE member subject behind a BINARY lookup index and a NOCASE invitation token digest are rejected; faithful rebuilds pass once probed; the lifecycle expected-revision column is added to a legacy table and an incompatible one rejected before DDL | [Migration regressions](tests/migration-regression.integration.test.ts) |
| The member and invitation expiry columns are added to tables from before them, keeping their rows, and a `TEXT` or `NOT NULL` one is rejected before DDL | [Migration regressions](tests/migration-regression.integration.test.ts) |
| Incarnation identifiers added to an existing install: owners backfilled, pre-upgrade history attributed to the live owner once and only from its latest initialization and after its latest deletion (earlier incarnations stay `NULL`), dead keys left `NULL` and not adopted by a later re-creation on a rerun, the new index created, and an incompatible column rejected before DDL | [Migration regressions](tests/migration-regression.integration.test.ts) |
| Expiry against the process clock without a `clock`; replace-on-expiry grants, keep/set/clear through `changeRole`, expired revokes, a permanent former owner, an invitation's membership expiry carried onto acceptance, and undecodable expiries failing closed; pending invitations in `(created_at, invitation_id)` order per tenant and resource; audit paging through equal timestamps, every refused cursor (another tenant's included), event IDs up to 256 characters, malformed rows and unrepresentable cursors throwing `SqliteSharingRowError`, bigint drivers, and both executors; incarnation identifiers kept across a transfer and a move; only the live incarnation listed after a same-instant delete and re-creation, a clock-skewed earlier event, a move away and re-creation, and a move in over an earlier occupant; cursors of another incarnation refused, a missing or empty owner identifier throwing; a delete and re-creation hiding the earlier incarnation from the adapter and `auditHistory()`; snapshots carrying `incarnationId` through a transfer and changing it on re-creation, list reads answering `undefined` for a stale or ownerless incarnation, and a missing owner identifier minted by the next write; ties and gaps paged exactly once and the page search bounded by the incarnation index; event IDs bounded at write time, cursor-poisoning ones included; lifecycle event IDs digested past 128 characters, when digest-shaped, or when the readable form cannot be issued as a cursor, and replayed | [Grants and history](tests/grants-and-history.integration.test.ts) |
| Each table's collation probe runs once per changed definition and is cached per table | [Migration cache](tests/migration-cache.integration.test.ts) |
| A same-key lifecycle retry authorized against a re-created resource conflicts; a genuine retry replays as applied; a legacy record without a stored revision (through the real migration) replays only while its row is gone and conflicts once the resource is re-created; the authorized revision is recorded exactly beyond 2^53; a failing libSQL `close()` never replaces the operation's error | [Integration](tests/sqlite.integration.test.ts) |
| Busy errors wrapped as an error's `cause` (bounded, cycle-safe) are retried | [Adapter unit tests](tests/adapter.test.ts) |
| A deletion authorized against a deleted generation conflicts on the re-created row nobody has initialized, under a fresh key, with its callback uncalled; a never-initialized first generation still deletes | [Integration](tests/sqlite.integration.test.ts) |
| Initialization under a key whose revision floor is at the largest INTEGER throws and commits nothing, in the adapter's transaction, a swallowed lifecycle transaction, and an application-opened one | [Integration](tests/sqlite.integration.test.ts) |
| Fences compare matched identity rows as exact text: a NOCASE membership reassigned to a case-confusable subject after preflight, and a NOCASE recipient address, are refused | [Integration](tests/sqlite.integration.test.ts) |
| Fence rows with another spelling, another tenant, a duplicate, a joined user of another spelling, or a non-string value fail closed | [Adapter unit tests](tests/adapter.test.ts) |

The concurrency suite opens a separate bun:sqlite connection per actor on one temp-file database in
WAL mode with `busy_timeout` 0 and `synchronous = OFF` (locking is under test, and an fsync per
commit only adds disk latency that a loaded CI runner can stretch past a test's timeout). A gate
inside the first writer's identity fence holds the write lock across real event-loop turns while the
competing connection is observed failing with `SQLITE_BUSY` and retrying; the multi-process case
spawns Bun workers that contend on the same file.

## Policy store and fence

`createPolicyStoreMigrations()`, `applyPolicyStoreMigrations(executor, { tablePrefix, retry })`,
and `createPolicyStoreRollbackMigrations()` add the policy-version, activation, active-pointer,
tenant-role, tenant-role revision, and policy-audit tables. `applyPolicyStoreMigrations` runs
every statement in one `BEGIN IMMEDIATE` transaction and then fails closed if a required column
or index drifted. `policyStoreTables(tablePrefix)` names them. The default prefix is `rolebook`,
which is independent of a resource's `sharingTablePrefix`. The sharing idempotency table gains a
nullable `policy_version` column through the existing upgrade-column pass.

`createSqlitePolicyStore({ executor, tablePrefix, busyRetry })` implements `PolicyStore`.
`createSqlitePolicyFence({ tablePrefix })` returns the fence. Pass it as `fencePolicy` to
`createSqliteSharingAdapter`. An adapter built with `fencePolicy` reports
`policyFence: "enforced"` and rejects an `applyMutation` that omits `expectedPolicy`. The fence
runs inside the mutation transaction, after the resource-revision compare and before the sharing
write. Counters are read with `CAST(... AS TEXT)`. `PolicyStoreRowError` is the row-decoding
error; `@rolebook/sharing` recognizes it with `isPolicyStoreRowError`. A tenant id must be a
non-empty opaque id of at most `MAX_OPAQUE_ID_LENGTH` (128) characters. The store refuses any other
value with `INVALID_TENANT` before it writes, and a stored tenant id that fails the same check is a
row error.

The policy-store tables must be in the same database file as the sharing tables, and
`createSqlitePolicyStore` and `createSqlitePolicyFence` must be given the same `tablePrefix`.
The fence issues its statements only through `input.executor`, the mutation's own transaction; it
holds no connection or executor of its own. `BEGIN IMMEDIATE` is the write lock, so the fence does
not insert a revision row just to lock one: a missing revision reads `"0"`.

Before the first `publish` (and before the first custom-role `define`), every process that writes
sharing state must run adapters built with `fencePolicy` (and, for writers,
`createVersionedSharing`). A process left on an unfenced adapter can commit under a superseded
policy; Rolebook cannot detect it. Store tables stay colocated as above.

## Protected application writes

Rolebook can own a local SQLite transaction for one application resource update.
`createSqliteProtectedWriteAdapter` binds the original sharing adapter and
VersionedSharing instance to the same checked `createBunSqliteExecutor`, local `createLibsqlExecutor`
or worker-backed `createBunSqliteQueryExecutor` executor.
Construct the ordinary sharing adapter and VersionedSharing first; then construct the
protected facade. Structural clones and remote libSQL executors are not supported authority
bindings for this API. Existing ordinary SQLite/libSQL sharing APIs remain available.

Two methods have distinct guarantees:

- `withAuthorizedTransaction(intent, callback)` authorizes a resource-wide action and
  gives trusted application code a transaction-scoped SQL executor. A field-only grant
  cannot admit this callback. Opaque callback SQL does not acquire managed field guarantees.
- `withManagedUpdate(intent)` takes a typed flat patch and has no SQL callback. It checks
  every declared field before generated SQL and again on the separately reloaded resulting
  row. Resource-wide and field-specific denies win. The generated update changes exactly
  mapped patch columns and the explicit post-version; undeclared physical column changes
  fail the postcondition. A declared no-op still requires authorization and advances version.

```ts
import {
  applyProtectedWriteMigrations,
  createSqliteLocalIdentityProjection,
  createSqliteProtectedWriteAdapter,
} from "@rolebook/sharing-sqlite";

// An explicit migration-owner operation, never run automatically by the adapter.
await applyProtectedWriteMigrations(executor, { tablePrefix: "application_authz" });

const identity = createSqliteLocalIdentityProjection({ table: "identity_projection" });
// sharingAdapter must have been constructed with this projection's
// lockEligibleSubjects/revalidateAuthorizationFacts and createSqlitePolicyFence().
const protectedWrites = createSqliteProtectedWriteAdapter({
  adapter: sharingAdapter,
  sharing,
  identity: identity.identity,
  environmentId: "production",
  authorityEpoch: "application-v1",
  journalPrefix: "application_authz",
  maxLifetimeMs: 5000,
  managed: {
    target: {
      schema: "main",
      table: "documents",
      // Complete actual catalog order, including columns not writable by a patch.
      userColumns: ["tenant_id", "id", "version", "title", "visibility", "rolebook_sharing_revision"],
    },
    fields: [
      { field: "title", column: "title", codec: "text" },
      { field: "visibility", column: "visibility", codec: "text" },
    ],
  },
});

const scoped = protectedWrites.forScope({ tenantId: namespace, actor });
const result = await scoped.withManagedUpdate({
  resource: { type: "document", id: documentId },
  action: "update",
  incarnationId,
  idempotencyKey,
  expectedVersion: "v7",
  postVersion: "v8",
  patch: { title: "Revised title" },
});
```

The managed target must be an ordinary permanent table in `main`. Column names and
catalog order must exactly match `userColumns`. The version column must use TEXT storage;
versions are caller-supplied distinct opaque tokens, not inferred numeric successors.
The schema is checked inside every fresh managed transaction. The exact generated sharing
key-guard trigger is required; other main or TEMP triggers, views, virtual/shadow tables,
temporary targets and generated columns are rejected. All mapped columns are validated
before and after the update, including mapped fields omitted from a particular patch.
`text`, `boolean` (SQLite INTEGER 0/1), and `safe-integer` (INTEGER within JavaScript's safe
range) are supported. Explicit null requires `nullable: true`. Unknown fields, accessors,
symbol/hidden properties, implicit scalar coercions and empty patches are rejected.

Unmapped columns still participate in exact physical change detection: text/blob bytes
are compared as hex, INTEGER digits as exact text, and REAL values through a round-trippable
SQL representation. Unsafe unmapped INTEGER values reach the trusted row projector as
exact decimal strings rather than rounded JavaScript numbers. The application projector
must produce valid policy facts from the full row. It must include every policy-relevant
attribute, including read-only attributes. Owner, ancestry and resource incarnation remain
unchanged; use the existing lifecycle API for resource moves and deletion.

The adapter computes the mapping digest from the immutable descriptor. Managed idempotency
binds that digest, mode, expected/post versions and sorted type-tagged patch entries. A
matching committed replay returns its stored receipt before current target-schema or live
policy validation; a changed mapping or payload under that key conflicts. Raw and managed
operations have separate intent identities. `lookupReceipt(rawIntent)` and
`lookupManagedReceipt(managedIntent)` are trusted server recovery APIs. After
`COMMIT_OUTCOME_UNKNOWN`, reconcile the exact intent instead of blindly rerunning effects.
A missing receipt alone does not prove another in-flight transaction cannot commit.

### Local authority and transaction semantics

The complete local identity projection is application-owned. Its columns are `tenant_id`,
`subject_type`, `id`, `eligible` (INTEGER 0/1), `revision` (INTEGER counter), `assignments`,
`groups`, `attributes` (JSON TEXT), and nullable `expires_at` (INTEGER epoch milliseconds).
Use a primary key on `(tenant_id, subject_type, id)` and NOT NULL for the other columns.
The actor row must contain every relevant assignment, group, eligibility and subject fact,
including absence. Every relevant source change updates that same row and revision;
`expires_at` is the earliest validity boundary of all represented facts. Separate unfenced
source tables or remote-provider freshness are not implied by this local projection.

A protected operation acquires `BEGIN IMMEDIATE` before reading authority. SQLite's single
writer lock excludes all independent writers through commit, including existing sharing,
policy and lifecycle operations. There is no automatic protected callback replay.
Independent contention reports `SQLITE_BUSY`; applications can reconcile receipts and
choose their own retry policy. The checked executor owns its connection across awaits,
rejects pre-existing/nested transactions and detaches transaction handles after completion.
Caught SQL/nested errors are sticky and abort the transaction. Same-connection queued work
runs only after the transaction settles.

Connections must use foreign keys, WAL for file databases, `synchronous=FULL` and
`busy_timeout=0`. Attached databases are unsupported in this protected path. Authority,
application resources and receipt/outbox SQL are bound to `main`; TEMP journal shadows cannot
divert durable writes. A namespace need not represent a SaaS organization.

SQLite's clock contract is exact integer milliseconds. Its `now` value is stable within
one SQL statement, not throughout the transaction. The common seal uses a newly read DB
clock, rejects regression and expired dependencies, and checks the maximum lifetime.
Same-millisecond evaluation/seal is valid. The guarantee is validity at seal, not an exact
COMMIT wall-clock instant. JavaScript cancellation is cooperative through `guard.signal`;
synchronous SQLite statements cannot be preempted by JavaScript timers. `maxLifetimeMs`
therefore gates commit eligibility and cooperative work, not SQL wall-clock preemption.

### Protected writes on the worker executor

`createSqliteProtectedWriteAdapter` accepts an executor made by `createBunSqliteQueryExecutor()`
from `@rolebook/sharing-sqlite/bun-query`. It is recognised by the package's own record of the
executors it made: a copy, a wrapper or a method taken from a real executor is refused like any
unchecked executor. As with the other executors, the Sharing adapter, the policy store and the
protected-write adapter must be built on the same executor object.

A protected run is one `BEGIN IMMEDIATE` transaction on one worker. Authorization reads its facts
inside that transaction, after the write lock is taken, so a revocation committed by any other
connection (another worker of the same executor or another process) before the run's `BEGIN
IMMEDIATE` succeeds is seen. The callback gets only the transaction's executor: the outer
executor refuses calls made from inside the run, and a handle kept after the run rejects every
call without reaching a worker.

**Lifetime.** `maxLifetimeMs` runs from the opening of the transaction until `COMMIT` is sent to
the worker. Here the parent thread stays responsive while the worker runs SQL, so the lifetime can
elapse while a statement is running. When it elapses before `COMMIT` has been sent, `guard.signal`
aborts, no further statement of the run is sent (statements already queued are refused), and the
transaction never commits. A SQLite statement already running in the worker cannot be
interrupted: the run waits for it to return, then rolls the transaction back, and only then
rejects with `ProtectedWriteTimeoutError`. That error can therefore arrive later than
`maxLifetimeMs` by the length of the running statement. The worker returns to the pool only after
the rollback is confirmed. Otherwise the caller receives `SqliteCleanupFailedError` with the
timeout in `originalError`. The retiring worker may hold a lock until it exits.

**`COMMIT`.** Once `COMMIT` has been sent the lifetime no longer applies, and the run reports only
what the database confirmed:

- `COMMIT` succeeded: the normal result, even if `maxLifetimeMs` passed while it was in flight;
- `COMMIT` failed with the transaction still open (for example a deferred foreign-key violation):
  the transaction is rolled back and that failure is reported;
- the worker was lost or the executor closed while `COMMIT` was in flight, or SQLite ended the
  transaction while `COMMIT` failed: `SqliteCommitOutcomeUnknownError` (`code:
  "COMMIT_OUTCOME_UNKNOWN"`), never a timeout, a denial or a claim of rollback.

The expiry check and the dispatch of `COMMIT` are one step: either the lifetime has run out first
and `COMMIT` is never sent, or `COMMIT` is sent and the lifetime can no longer settle the call.
There is no commit timeout: after `COMMIT` is sent the call settles only when the worker answers or
is lost. Because a running SQLite statement cannot be interrupted, a `COMMIT` that never returns
leaves the call pending and its worker occupied (`close()` still ends it, with an unknown outcome).

An unknown outcome must be resolved after the fact with the exact-intent receipt lookup
(`lookupReceipt`, `lookupManagedReceipt`, `lookupManagedUpdatesReceipt`,
`lookupManagedDeleteReceipt`, `lookupManagedMoveReceipt`), not assumed. Running the same intent
again with the same idempotency key is safe: it replays a committed receipt and runs the work only
if nothing committed.

**Receipts.** The application mutation, its receipt and its outbox event are written in the one
transaction: after any failure, including the loss of the worker at any point, all three are
present or all three are absent. A lookup that finds no receipt does not prove a rollback while
the `COMMIT` may still be in flight: on this executor a lookup can run on another worker when one
is free, and then answer before the run that writes the receipt has finished. With a single
connection (`maxConnections: 1`) the lookup waits for the run holding that connection, its
`COMMIT` included. No API of this package reports "rolled back" from a missing receipt.

**Other failures.** A request or a response over the 2 MiB message cap inside a run fails the run
with `code: "QUERY_UNAVAILABLE"` and rolls the transaction back, so a write whose result could not
be returned never commits. A worker lost during a statement also reports `QUERY_UNAVAILABLE`.
If `ROLLBACK` fails or the worker dies during it, the pool retires that worker and the caller
receives `SqliteCleanupFailedError`. The original error is kept for diagnosis only. A rollback
request cannot yield a denial, refusal or replayed receipt in this case. `close()` during a
run fails a run whose `COMMIT` was not sent, which then never commits, and reports
`SqliteCommitOutcomeUnknownError` for a run whose `COMMIT` was in flight.

**Named queries.** A protected write is ordinary work on the executor: it waits for a free worker
in arrival order and holds that worker from `BEGIN IMMEDIATE` to the end of its `COMMIT`. Query
leases never wait: a named-query page asked for while every worker is busy answers
`QUERY_UNAVAILABLE`, so long protected writes can make pages unavailable. Size `maxConnections`
for the protected writes and other work you expect to run at once plus the pages that must still
be answered meanwhile, and keep protected callbacks short. An open query lease keeps its snapshot
across a protected write committed on another worker.

**Parity with `createBunSqliteExecutor()`.** A protected run gives the same result on the worker
executor as on the synchronous Bun executor when every request and response of the run fits the
2 MiB message cap and the result does not depend on the order in which concurrent runs obtain
SQLite's write lock. The two differences:

- the message cap: a run with a request or response over 2 MiB fails and rolls back here, and
  would succeed on the synchronous executor;
- concurrency: one synchronous connection queues runs one after another, while separate workers
  contend for SQLite's single write lock. Protected writes require `busy_timeout=0`, so a run whose
  `BEGIN IMMEDIATE` meets the write lock held by another worker (or any other connection) fails at
  once with that `SQLITE_BUSY` error, which `isRetryableBusyError()` recognises. It fails whole:
  its callback or managed operation has not started and nothing of it is written. Protected runs
  are not retried automatically; retry with the same intent. With `maxConnections: 1` protected
  writes of one executor queue for its single worker in arrival order and never contend with each
  other; with more connections they can, and so can every other writer of the file.

Every worker connection is set to `synchronous=FULL` when its worker starts (replacements
included), and that start verifies it together with `busy_timeout=0`, foreign keys, WAL and UTF-8.
Before its `BEGIN IMMEDIATE`, every protected run reads `synchronous` and `busy_timeout` on the
connection that will run it and fails with `CONSISTENCY_UNAVAILABLE`, without opening a
transaction, when they are not FULL and 0. A setting changed through `query()` applies to one pooled
connection only, so do not change these. `synchronous=FULL` makes every commit through the worker
executor wait for its WAL write to reach the disk.

Raw callbacks, row projectors, schema and participating source writers are trusted
application code. They must not issue transaction control, escape executors, alter authority
settings, mutate journals, or perform external effects. The managed guarantee concerns the
one target row and declared fields; it is not a sandbox for other tables or arbitrary schema
side effects. First-party journal tables must remain under their migration owner's control.

### Receipts and outbox

`createProtectedWriteMigrations` exposes the versioned DDL; prefer
`applyProtectedWriteMigrations` to run it atomically and validate existing definitions.
Repeated application is safe; incompatible definitions fail instead of being repaired.
Receipts have no application-resource foreign key, so deletion/recreation cannot erase a
committed outcome. The business update, receipt and stable outbox event commit together.

`createSqliteProtectedWriteOutbox({ executor, tablePrefix, environmentId })` exposes
`claim({ limit, leaseMs })` and `acknowledge(deliveryToken)`. Deliver after commit and
deduplicate by `eventId`; acknowledge the exact environment/generation lease. Expired or
stale workers cannot acknowledge a newer claim. Delivery is at least once. This API does not
install a delivery loop, retention policy, dead-letter UI or external audit sink.

The journal migration, recording, claim and acknowledgement paths reject main and TEMP
triggers on journal tables. Claim and acknowledgement hold one owned `BEGIN IMMEDIATE`
transaction across the trigger check and mutation. Receipt lookup does not execute triggers
and remains available after schema drift for recovery.

Managed `resourceFromRow` receives native SQLite values, including integer `0`/`1` for
booleans; normalize these explicitly when constructing canonical policy attributes. An
unmapped integer outside JavaScript's safe range is supplied as exact decimal text, never a
rounded number. Mapped safe integers outside that range fail. Managed intent strings must
be well-formed Unicode; lone surrogate code units are rejected before SQL.

### Protected-write acceptance evidence

The file-backed suite `tests/protected-authority.integration.test.ts` uses two independent
connections for each of Bun SQLite, local libSQL and the worker executor (one worker thread), with
WAL and no busy waiting; the receipt and outbox, delivery and managed move suites run on the same
three executors from the same test bodies. `tests/protected-worker.integration.test.ts` adds the
worker executor's own acceptance cases: the deadline against a statement or `COMMIT` in flight,
worker loss and `close()` in each phase, rollback failure, concurrent revocation, the message caps,
receipt lookup during `COMMIT`, and one executor serving named queries too. The protected-authority suite runs the five canonical raw-write
fixtures and nine shared managed-write fixtures from `@rolebook/sharing-testkit`, plus these
named boundary checks:

| Contract | Named acceptance test |
| --- | --- |
| Independent writer exclusion | `SQLite independent writer is busy while protected authority holds BEGIN IMMEDIATE` |
| Duplicate concurrent intent | `SQLite concurrent identical intents on independent connections commit one business outcome` |
| Policy publication | `SQLite policy publication cannot interleave and the next protected snapshot sees the deny` |
| Existing grant/revoke compatibility | `SQLite existing Sharing grant and revoke remain compatible with protected updates` |
| Lifecycle and incarnation | `SQLite lifecycle delete and recreate preserve receipts and reject the prior incarnation` |
| Before/after typed policy conditions | `SQLite native boolean and integer projections authorize both before and after state` |
| No-op, null, boolean and safe integer | `SQLite managed scalar codecs, null and no-op version advance are exact` |
| Exact unmapped row evidence | `SQLite unmapped REAL BLOB and wide INTEGER retain exact physical evidence` |
| Embedded NUL evidence | `SQLite protected fingerprints retain bytes after an embedded NUL` |
| Trigger confinement | `SQLite managed rejects TEMP triggers and tampered first-party guard before mutation` |
| Replay before current schema checks | `SQLite managed replay survives schema drift while changed mapping conflicts first` |
| Main-database journal durability | `SQLite TEMP journal shadows cannot divert committed receipt or outbox durability` |
| Journal trigger rejection | `SQLite journal main and TEMP triggers cannot erase atomic receipts or events` |
| Worker schema check and replay | `SQLite journal worker guards are atomic and receipt replay survives trigger drift` |
| Unknown commit reconciliation | `SQLite lost COMMIT acknowledgement reconciles without rerunning the callback` |
| Exact expiry at seal | `SQLite identity and membership expiry crossing seal roll back exact millisecond authority` |
| Monotonic clock assumption | `SQLite common seal rejects clock regression and accepts a non-decreasing clock` |
| Complete identity projection | `SQLite complete projection covers groups, absence and stale fact rejection` |
| Sticky failures | `SQLite caught query and nested failures cannot commit business effects` |
| Deadline and detached callback | `SQLite exact local identity expiry and callback deadline roll back` |
| Migration and stored-data integrity | `SQLite journal corruption and incompatible migration fail closed` |
| Unicode intent integrity | `SQLite managed rejects lone Unicode surrogates before writing` |

Run `bun run verify` in this package with the repository's pinned Bun version. The command
includes source and test typechecks, the declaration/build output, and the full adapter test
suite with the existing coverage gates. These checks establish the supported local SQLite
contract; they do not establish remote libSQL protected-write support, cross-database atomicity,
or arbitrary application-trigger confinement.

Local libSQL (`@libsql/client >=0.17.0 <0.18.0`) takes ownership of its current connection for each
transaction and opens a new connection for later client work. Connection-local TEMP objects and
attached databases do not carry over after that transaction. The checks run on the actual
transaction connection. The executor rejects callback attempts to escape through any executor
wrapping the same client, waits for the transaction's pending queries, and makes caught query/nested
failures abort. After `SQLITE_BUSY` on the client's idle connection (a `BEGIN`, a bare query's
statement or `COMMIT`, or a `PRAGMA`), the executor replaces that connection with
`client.reconnect()`, which clears the busy statement libSQL can keep there without disturbing
detached transactions; it never retries the operation or invokes its callback. A replacement that
throws retires the executor with `SqliteCleanupFailedError`. Settings made through `executor.query()`
on the idle connection (`PRAGMA foreign_keys`, `busy_timeout`, `synchronous`, TEMP objects) do not
outlive the next `transaction()` or a replacement. Connection-specific
PRAGMAs must satisfy the protected contract on every new connection.

Managed user-column lists cannot contain the internal aliases
`__rolebook_resource_version` or `__rolebook_sharing_revision` (case insensitive).
The tenant, ID, version and revision column names must match their configured descriptor
spelling exactly. Ordinary application names such as `resource_id` remain supported and
retain their actual values in the policy projector, including exact wide-integer text.

Protected local libSQL requires a **file-backed main database**. The owned transaction checks
its actual `PRAGMA database_list` before business work and rejects an empty main filename.
In-memory local libSQL cannot retain its database across the driver's connection transfers.
Bun SQLite in-memory databases retain their single connection and remain supported.


### Scoped receipt lookup and worker recovery

Use `createSqliteProtectedWriteReceipts({ receiptRoute: protectedWrites.receiptRoute() })`.
`receiptRoute()` is the opaque route created once by `createSqliteProtectedWriteAdapter`; it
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
successful gate is not proof of rollback, in particular while the
write's `COMMIT` may still be in flight. This key lookup does not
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
know. Apply the admission migration before starting this adapter: a missing column is
`profile_mismatch`. Running the migration again leaves existing rows at floor 2. The receipt key
stays environment, scope, actor type, actor id, and idempotency key. `SQLITE_BUSY` while opening
an enrolled batch, including on the worker executor, is `HIERARCHY_UNAVAILABLE` with reason
`serialization_conflict`. A floor outside 2 or 3, and a floor that changes before the final
admission fence, refuse with `HIERARCHY_UNAVAILABLE` / `protocol_floor`. That reason is the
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
external ancestor dependencies are not included. See the [checked usage and complete boundary](https://rolebook.dev/docs/sharing-sqlite/managed-deletion).

## Optional nested teams

Rerun `createHierarchyControlMigrations` before using a graph. The new `STRICT` tables are
`<prefix>_group_graph`, `<prefix>_group_node`, `<prefix>_group_edge`, and `<prefix>_group_repair`
in `main`, plus the highest-child index. A `temp` shadow of those names is refused. Flat tenants
are unchanged until a graph row exists.

SQLite has no SQL roles. Drain old application connections before activation; exclusive deployment
authority is the credential boundary. Configured adapters fence lineage inside the mutation
transaction: the graph row is admitted before the resource read, and membership is compared after
eligibility. `BEGIN IMMEDIATE` excludes a concurrent membership insert for the whole transaction.
The optional `@rolebook/teams/sqlite` directory is the thin registry binding and is not imported
here. `createSqliteGroupGraphFacade()` is the authorized command facade, the SQLite counterpart of
`createPostgresGroupGraphFacade()`. Confirmation re-reads the bootstrap row and the control
projection and does not take a user permission. An invitation issued or consumed under the profile
stores the canonical direct-group list (`lineage_direct`) and the lineage witness encoding (`lineage_witness`) from the same subject fact. Historical rows leave both null.

## Managed same-tenant moves

Configure `managedMove` beside `managed` to reparent one leaf between two SQL-authoritative root parents.
`withManagedMove(intent)` checks child pre/post permissions and both parent permissions, retains direct grants,
and records one atomic receipt/event. `lookupManagedMoveReceipt(intent)` recovers exact historical outcomes.
See [configuration, usage and limits](https://rolebook.dev/docs/sharing-sqlite/managed-moves).

Managed update/batch/delete/move projections now validate stored-text fidelity before authorization.
See [stored-text fidelity and driver boundaries](https://rolebook.dev/docs/sharing-sqlite/protected-updates#stored-text-fidelity-in-managed-operations). Exact receipt replay remains independent of current decoding.

## Guardrails approval store

`@rolebook/sharing-sqlite/guardrails` exports `createSqliteApprovalStore`, a durable
`ApprovalStore` for `@rolebook/guardrails`, with `createSqliteApprovalStoreMigrations` and
`applySqliteApprovalStoreMigrations`. `@rolebook/guardrails` is an optional peer dependency used
only by this entry: the package root never references it, so an application without guardrails
does not install it.

```ts
import { createApprovals } from "@rolebook/guardrails";
import {
  applySqliteApprovalStoreMigrations,
  createSqliteApprovalStore,
} from "@rolebook/sharing-sqlite/guardrails";

await applySqliteApprovalStoreMigrations(executor);
const approvals = createApprovals({
  store: createSqliteApprovalStore({ executor }),
  guardrails,
  tenant,
});
```
