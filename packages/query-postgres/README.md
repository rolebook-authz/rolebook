# @rolebook/query-postgres

Use `registerQuerySource` on your server to page through PostgreSQL rows your application owns.
The executor returns keys granted by whole-resource Core checks. It also offers a point lookup,
an exact bigint count and a page with an exact total on the same snapshot.

```sh
npm install @rolebook/core@^1.1.0 @rolebook/query-postgres@1 pg@^8.23.1
```

Core 1.1.0 adds the query analysis entry point used by this package.

[Registration and pagination guide](https://rolebook.dev/docs/authorized-lists) ·
[API reference](https://rolebook.dev/docs/api/query-postgres)

Register a dedicated `pg.Pool`, fixed mapping, trusted resolver and 32 random server key bytes.
For each operation supply an authenticated tenant, actor and session identifier. Each call owns
a new repeatable-read, read-only snapshot on PostgreSQL 13–18. Registration and every operation
check the catalog. Only a successful commit releases results to the caller. A sealed cursor
carries a position. Authority and membership are loaded again on resume.

In checked mode a page may be empty and still have a continuation. Stop at `state === "end"`. The candidate
budget defaults to 10,000. Without proof that all mapped resources fit Core, a page also
validates every filtered tenant row, including those before the cursor. Exact operations
refuse on budget overflow. Treat filters, relative order and progress through denials as
disclosures. Keep decision details, database errors, credentials and cursors out of logs.

## Database mode

Use `mode: "database"` with `strategy: "domain"`, `"occurring"` or `"auto"` and omit
`scanBudget`. Core decides at most 256 classes per operation, including denials.
Domain needs static validity and bounded observations. Occurring discovers real classes
across the entire filtered tenant snapshot and can validate missing text bounds there.
Auto prefers domain when eligible. An unsupported plan fails with `PLAN_UNSUPPORTED`.
List scalar identity names in `equalityFacts` to group fixed comparisons. Otherwise even
`exists` observes exact values. A continuation requires the same requested and resolved
strategy. Database pages report `more` only with another grant in that snapshot.

## Relationship facts

Register up to 16 private `relationships` on the source, within the 64-fact limit.
Use a required root column, key or typed actor on each endpoint of a directed pair or
single lookup. Canonical IDs, tenant equality, fixed term membership, inclusive starts
and exclusive expiry apply at the lease instant. A NULL boundary needs explicit
`nullIsOpen: true`. Text edge identities require a tenant scan unless a
validated `CHECK (octet_length(column) BETWEEN 1 AND 128)` bounds them. Index tenant and endpoints
for the correlated lookups.

Register only authoritative tables or synchronously maintained projections with a
unique true tenant readiness marker. Update completeness atomically. Incomplete
authority fails even for empty results. By default complete absence supplies present `false`.
Use Core equality to test it. Duplicate matches preserve root cardinality across
point checks, both list modes, projections and totals. No relationship column
becomes observable. See the [watcher example](https://rolebook.dev/docs/authorized-lists#require-an-active-relationship).

Add `scalar: { column: { name: "role", codec: "text" } }` to read a current role.
Prove at most one row **before** filtering with an immediate whole-table unique
B-tree on the tenant and endpoints or any nonempty subset. A status history key
does not qualify. Each lookup preserves one root even alongside other lookups.
No qualifying row omits the fact. A matched SQL NULL supplies present null.
Use Core `exists` to distinguish them. Boolean, enum, text/varchar and UUID
outputs qualify, plus int4/int8 with `as: "id"` for canonical decimal strings.
All mapped values, including unread roles, require whole-list validity.
A point checks only its own scalar values.

## Project, search and aggregate

Supply `dimensions` (even `[]`) and keep the registration literal with
`as const satisfies SelectOptions`. Register only columns every authorized referencing
row may disclose, including a dimension's presence or absence. Each tenant-qualified
LEFT JOIN preserves a root and supplies nulls for missing references. Independently
protected dimensions require a different read. Checked `projectPage(q, project)`
keeps the ordinary budget, validity pass and last consumed position. It fetches only
granted keys before commit, preserving order even on incomplete pages.

Database `select(q, shape)` returns frozen rows and resumes after the last emitted row
on granted lookahead. `aggregate` reports `end` or `truncated` without a cursor.
Use qualified fields such as `root.title`. Booleans remain booleans, other ordinary
values are strings or null. Count is bigint. Attested sums and extrema are exact
strings or null. Keep list, projected page and select tokens separate. Changing the
shape invalidates a token. Changes to live joins, order or ranks can skip or repeat rows.

Qualified search configurations require operator-owned dictionaries and files.
Only builtin parsers and self-contained simple, synonym, ispell and snowball templates
qualify. Thesaurus can delegate to an unpinned dictionary and is unsupported.
Search materializes authorized joins before matching and ranking, including on resume.
This may scan all grants, spill and preclude a base-table GIN lookup. Even with shape
filters an oversized authorized document can cause `TRANSACTION_FAILED`.
Native rank is float32 promoted exactly to float8. Drain, reindex as needed, bump the
revision and register again across search, dictionary, binary or platform changes.
For other feeds check the actual B-tree plan for tenant, equality predicates, order and
key, plus tenant/key indexes with C collation for text joins.
See the [typed example](https://rolebook.dev/docs/authorized-lists#return-named-fields).

## Authority and deployment

Only the resolver receives the frozen lease. Await one read at
a time and load complete tenant authority from the registered tables. A read above 4,096
rows fails. Use native instant predicates for expiry and treat the end as exclusive.
Resolve mutable authority inside this snapshot and refuse missing or ambiguous required
records. The executor receives the preflighted Core binding and can return a result only
after an acknowledged commit.

A completed SELECT and an observed read are separate events. The lease requires
each successful read to deliver its rows to a fulfillment handler before the resolver
finishes. A delayed `await` works, including after the SELECT finishes. A discarded
read fails with `AUTHORITY_INVALID` even if a later read was awaited. Attaching only
`catch` or `finally` forwards that obligation to the resulting promise. Overlapping
reads also fail, and outstanding database work drains before rollback.

JavaScript exposes delivery to a handler, not what the caller does with the rows.
A `then` callback can ignore them. Promise assimilation by `Promise.resolve`,
a combinator or an async helper can receive them even when its own promise is
discarded. The lease cannot detect arbitrary detached work or require an entire
chain to be awaited. Keep the whole chain inside the resolver and await it.

Use a dedicated SELECT role. Coordinate changes to DDL, roles, policies, partition membership
and trusted functions with registration. Drain operations, migrate, bump the source revision
and register again. ACCESS SHARE alone cannot serialize every such change.

Active row security requires an applicable permissive policy with an explicit
`USING (true)` or the supported tenant equality. An omitted `USING` contributes no grant.
Reserve a dedicated application setting such as `app.tenant_id`. Capture rejects the
`pg`, `pg_*`, `rolebook` and `plpgsql` namespaces. Admission also checks installed extension
names and visible setting prefixes. Keep the namespace separate from other modules,
including ones loaded later or visible only to privileged roles.

Run `bun test packages/query-postgres/tests --timeout 30000` after building Core.
Set `ROLEBOOK_POSTGRES_TEST_URL` to an isolated test database where a non-superuser,
non-BYPASSRLS fixture owner can create schemas. Set `ROLEBOOK_QUERY_READER_URL` for a
separate restricted reader in the same database. Without it, optional runs skip the
separate-reader tests and use the owner for the remaining tests. FORCE RLS still applies.
Set `ROLEBOOK_REQUIRE_POSTGRES=1` to require all PostgreSQL contracts, including the
separate reader and the cloned-template test. Provision the `rolebook_query_fixture.copy_template`
text search template once as shown in [the CI bootstrap script](../../.github/scripts/provision-postgres.sh).
Grant the fixture owner USAGE on that schema.
Workspace coverage requires them. Workspace verification also runs `bun run test:packed`
from this package. This installs the pinned Node floor and exercises the packed package
against the test database, including registration, rollback and live revocation.
The tests exercise ICU, public.citext, temporary shadows
and a foreign partition when the server provides the corresponding capabilities. The foreign
fixture uses an existing server named `rolebook_fixture` with USAGE for the fixture owner.
