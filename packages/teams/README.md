# @rolebook/teams

Flat, bounded team principals for Rolebook and `@rolebook/sharing`. Share a resource with a team
and every current member inherits that access; remove someone from the team and their team-derived
access ends on their next request, while a direct grant to them still applies. Deny precedence,
tenant isolation, pagination, and revocation guarantees are unchanged.

```ts
// Share "Brand Assets" with the Design team as editors.
await sharing.forTenant({ tenantId, actor: owner }).execute({
  kind: "grantRole",
  resource: { type: "project", id: "brand_assets" },
  subject: { type: "team", id: "design" },
  role: "editor",
  idempotencyKey: "share-brand-assets",
});

const decision = await sharing
  .forTenant({ tenantId, actor: alice })
  .authorize({ resource: { type: "project", id: "brand_assets" }, action: "update" });
decision.decision?.matched?.via; // { type: "team", id: "design" }: "editor through Design team"
```

## Rules

- **Flat.** Teams contain individuals, never other teams. Rolebook compares principals with
  assignment subjects and never expands them.
- **Bounded.** At most `MAX_TEAMS_PER_SUBJECT` (64) teams per subject per tenant, Rolebook's
  `MAX_PRINCIPALS`. More, or a malformed team record, throws `TeamDirectoryError` and the request
  fails rather than silently dropping a team that might carry a deny.
- **Tenant-scoped.** Every lookup takes an explicit tenant and subject. Nothing is derived from an
  active organization, active team, or session.
- **Exact IDs.** A team is matched only by the ID `teamsOf()` reports: for the SQL directories, the
  database's canonical text of the row's ID (`id::text`). Another spelling that a uuid, integer,
  citext, or case-insensitive column would coerce to the same team (`6F1C…`, `007`, `Design`) is
  refused as a grant or invitation target, because a membership stored under it would never match
  the team's members, and a deny granted that way would never apply.
- **Never actors, never owners.** A team resolves only as a grant or invitation target. `TeamRef` is
  branded so `transferOwnership`, `initializeResource`, and memory seeds reject it at compile time,
  `@rolebook/sharing` rejects it at runtime (`GROUP_CANNOT_OWN`), and the adapters reject it again
  (`group_owner`).
- **No self-promotion.** An actor cannot grant, change, or invite a team they belong to. They may
  revoke (un-share from) their own team, because that only reduces their access, unless the team's
  role carries a deny: removing that could raise their own access, so it stays `SELF_PROMOTION`.
  The resource's owner is the exception and may always remove such a deny.
- **Denies on teams are the owner's.** Only the owner may grant, change, or invite a team to a role
  that carries a deny, so a manager cannot lock the owner out through a team the owner is in. Every
  other grant is bounded by the sharing module's delegation ceiling: a manager hands out, changes,
  or removes only access it holds itself, including the access a removed deny was blocking, and an
  invitation lapses if its creator loses that authority before it is accepted.
- **Fenced.** Every team a principal belongs to carries a `TEAM_MEMBERSHIP_AUTHORIZATION_FACT`
  tagged with its team. A mutation sends a team's fact only when that team holds a membership on the
  mutated resource, or is the recipient of the invitation being accepted; the PostgreSQL fence
  rechecks each one under a row lock, so leaving a team is fenced. Joining one is fenced too: every
  principal also carries one `TEAM_SET_AUTHORIZATION_FACT` with its complete team set, even when
  that set is empty, and it travels with every mutation. The fence reads the set again in the write
  transaction; if it changed, the mutation rolls back and restarts, so the sharing module resolves
  the principal again and authorizes against the new teams, including any deny they carry. Granting
  a team verifies under lock that the team belongs to the tenant.

## Optional nested lineage

`withTeamLineage()` is a separate wrapper. It does not change `withTeams()`. Do not wrap the same
team type with both. It expands a member's direct teams through parent teams for one configured
transactional profile: longest path at most 4, at most 64 groups after deduplication, and a typed
unavailable result when the closure is cyclic, corrupt, over budget, or missing registry evidence.
Core still receives the flat list. A team subject stays eligible as a grant or invitation
target and never acts or owns. A nonempty base assignment still needs its own subject-scoped
fact before any lineage fact is added. The graph token is the graph row's lifecycle generation
from that same transaction, not a caller-chosen string. The storage adapter recomputes the
lineage and byte-compares it; a different valid lineage conflicts, and duplicate, over-cap, or
malformed evidence is unavailable. On PostgreSQL a write takes `LOCK TABLE ... IN SHARE MODE` on
the membership table before its first read, because `FOR SHARE` cannot be combined with `DISTINCT`
and a later lock would not refresh the snapshot.

The directory has to be a transaction-local registry. `createPostgresTeamLineageDirectory()` and
the optional `@rolebook/teams/sqlite` export `createSqliteTeamLineageDirectory()` qualify.
`teamIdsGloballyUnique` is not an IDs-never-reused declaration. Clerk, WorkOS, and Better Auth
directories do not qualify. Groups still never act or own, and `membersOf()` stays direct-only.
Enrolled SQL wiring is in
[Nested lineage](https://rolebook.dev/docs/teams#nested-lineage): the directory and graph
supply that team type's current membership, and the local identity projection supplies eligibility,
assignments, base facts, and other group types.

The acceptance manifest delegates `sharing.group-lineage/1` for
`a71-lineage-four-hops-reach-subject` and `a71-lineage-five-hops-refused` to
`tests/lineage-hops.integration.test.ts` on the default SQLite worker and
`tests/lineage-hops.postgres.integration.test.ts` on PostgreSQL. Those tests call the public
adapter, resolver, and Core. The acceptance runner does not treat a Core check of the fixture's
stated principals as that proof. PostgreSQL runs when `ROLEBOOK_POSTGRES_TEST_URL` is set, and
CI sets `ROLEBOOK_REQUIRE_POSTGRES=1`. Four parent links authorize as `document_viewer` via the
furthest team. The fifth public link is refused, and a planted fifth-level row is `graph_corrupt`
for the whole check: the far team is not dropped. The fixture token remains
`lineage_depth_exceeded`. Diamond, 64/65, and same-id tenant checks are in
`tests/lineage-gaps.integration.test.ts` and are not part of that delegation. Sixty-five distinct
direct teams are `HierarchyUnavailableError` `principal_cap`; the 64-team read still allows, and
the graph stays active. Flat directories still throw `TeamDirectoryError`.
`withTeamLineage` does not answer a strict page (`identity_evidence_missing`). A page whose
identity is the local projection fails the whole page with `graph_corrupt` when the graph is
unhealthy.

## Fences are required

Once identity is wrapped with `withTeams()`, the storage adapter **must** be configured with team
fences: `createPostgresTeamFences()` (or `createBetterAuthTeamFences()`) for PostgreSQL, or the
equivalent `fenceEligibleSubjects` and `revalidateAuthorizationFacts` for the memory adapter.
This package ships no SQLite fences yet: with `@rolebook/sharing-sqlite`, write a team-aware
`lockEligibleSubjects` and `revalidateAuthorizationFacts` that read your team tables inside the
adapter's transaction, as described in that package's README. The SQLite contract suite in
`tests/sqlite-contract.integration.test.ts` shows a test-only example.
Every mutation by a principal `withTeams()` resolved carries its team-set fact, so without a fact
fence every such mutation fails closed with `NOT_TENANT_MEMBER` (the adapter's
`identity_ineligible`), and the adapter logs once which fact types were unfenced.
Without a team-aware eligibility fence, granting a team fails the same way.

The team eligibility fence also refuses any team the adapter offers as an owner (its
`ownerCandidates`: initialization, ownership transfer, a move's retained owner). This holds even
when the storage adapter's `groupSubjectTypes` does not name your team type, so a direct
`initializeResource()` or `transferOwnership` with a team owner fails closed as
`identity_ineligible` rather than relying on that list alone. A custom team fence must do the same.

Cost: a mutation fences one membership row per team that holds a membership on the mutated
resource, not one per team the actor belongs to, plus one read of the actor's team set. A
concurrent removal from an unrelated team cannot fail the mutation. Any change to the actor's team
set between preflight and the write transaction, related or not, restarts the mutation, which ends
`CONFLICT` only if the set changes again before every retry.

## Directory failures throw

`TeamDirectoryError` (more than 64 teams, a malformed team record, or a subject type the directory
does not answer for) propagates out of `authorize()` and `execute()` as a rejected promise, even for
resources the subject owns. This is deliberate: it is an application data fault, like
`InvalidCandidatePageError`, and turning it into an ordinary denial would hide it while silently
dropping a team could drop a deny. Catch it at your framework boundary, report it, and answer with
a generic error. Strict listings do not reach the directory at all with the wiring this package
ships: see [Listing with teams](#listing-with-teams).

## Listing with teams

`listAccess()` and `listAccessible()` read every page from one consistent snapshot
(`@rolebook/sharing`, "One consistent snapshot per page"). The wiring this package ships does not
provide the evidence such a page needs, so with it both listings throw
`AccessListingUnavailableError`:

- **`withTeams()` supplies no page identity.** It resolves teams through the directory, outside any
  page snapshot, and offers neither `capturePagePrincipal` nor `resolvePagePrincipal`. On a
  supported executor (the checked `createPgExecutor` pool) the reason is
  `identity_evidence_missing`; on an unsupported one (PGlite, a custom `PgExecutor`) it is
  `capability_missing`, which is checked first.
- **`createPostgresTeamFences()` and `createBetterAuthTeamFences()` supply no eligibility evidence.**
  Their `lockEligibleSubjects` has no `readEligibleSubjects` twin.

Adding `readEligibleSubjects` alone is not enough. A strict page with teams needs both:

- identity evidence for the identity the sharing instance uses, covering every team fact: one of
  - a SQL `pageIdentity` naming an identity adapter that answers **exclusively** from a complete
    transaction-local projection of the user and team facts. Binding `pageIdentity.source` to the
    provider-backed `withTeams()` object beside a synchronized copy does not qualify: the same
    object is necessary but not sufficient, so replace `withTeams()` with an identity that reads
    the projection;
  - in memory, a synchronous `capturePagePrincipal` over complete in-process user and team state;
  - a `resolvePagePrincipal` bracket with an honest, non-repeating `revision` within an `epoch`;
- an eligibility reader that reads the same authority as the adapter's eligibility fence, inside the
  page transaction.

This package does not implement either. `authorize()`, `execute()`, `permissions()` and
`membersOf()` are unaffected.

## Core API (`@rolebook/teams`)

- `TeamDirectory.teamsOf({ tenantId, subject })` returns the subject's current teams: a bounded,
  deduplicated, frozen list of `TeamRef`. `TeamRegistry` adds `teamExists({ tenantId, team })`,
  used to admit a team as a grant or invitation target.
- `withTeams(identity, { teams })` wraps any `TenantIdentityAdapter`. Individuals keep the base
  adapter's eligibility, assignments, facts, attributes, and any `groups` it already reports, and
  gain their teams, one team fact per team, and one team-set fact; the merged groups are still
  capped at 64. The team-set fact's `values` are `teamType` and `teamIds`, the set as
  `encodeTeamSet(ids)` writes it: a JSON array of the distinct IDs in ascending UTF-16 code-unit
  order (`"[]"` for no teams). A base principal that has workspace assignments but no authorization
  facts of its own cannot be fenced, so `withTeams()` returns it as ineligible; the team-set fact
  does not count as one. Team subjects resolve as group principals (`group: true`) when `teamExists` says so. A team
  invitation matches a current tenant member who is a current member of that team; the resulting
  membership belongs to the team.
- `principalSet({ subject, teams })` builds `principals` for Rolebook's `bind()` and
  `requestingPrincipals` (subject first) for sharing reads, for applications that call Rolebook
  directly.
- `resolveTeams(directory, input)` validates any directory's answer; `teamRefsFromIds(ids)` does the
  same for raw IDs read by a custom directory.
- `TeamMemberDirectory.membersOf({ tenantId, group, limit, cursor })` pages one team's direct
  members; see [Team members](#team-members).

```ts
import { createAuthorizer } from "@rolebook/core";
import { principalSet } from "@rolebook/teams";

const teams = await directory.teamsOf({ tenantId, subject });
const { principals } = principalSet({ subject, teams });
const decision = createAuthorizer(policy)
  .bind({ subject, principals, assignments })
  .explain({ permission: "project:update", resource });
decision.matched?.via; // the team whose assignment decided
```

## Better Auth (`@rolebook/teams/better-auth`)

Enable teams in Better Auth's organization plugin (`organization({ teams: { enabled: true } })`).
The directory reads the plugin's `team` and `teamMember` tables through the same
`ParameterizedSqlExecutor` you give `@rolebook/sharing-postgres`, always filtering by the explicit
organization ID (the sharing tenant) and user ID:

```ts
import { createSharing } from "@rolebook/sharing";
import { createBetterAuthIdentityAdapter } from "@rolebook/sharing-better-auth";
import {
  createPostgresMembershipEligibilityFence,
  createPostgresSharingAdapter,
} from "@rolebook/sharing-postgres";
import { withTeams } from "@rolebook/teams";
import {
  createBetterAuthTeamDirectory,
  createBetterAuthTeamFences,
} from "@rolebook/teams/better-auth";

const teams = createBetterAuthTeamDirectory({ executor, schema: "auth" });
const fences = createBetterAuthTeamFences({
  schema: "auth",
  eligibility: createPostgresMembershipEligibilityFence({
    table: ["auth", "member"],
    tenantColumn: "organizationId",
    subjectIdColumn: "userId",
  }),
  // authorizationFacts: createPostgresWorkspaceRoleAuthorizationFactFence({...}) if roles are mapped
});
const adapter = createPostgresSharingAdapter({ executor, resource, ...fences });
const sharing = createSharing({
  definition, // wire `adapter` into the resource configuration
  identity: withTeams(createBetterAuthIdentityAdapter({ directory }), { teams }),
  invitationTokens,
});
```

A mutation that carries non-team facts, such as mapped workspace roles, while no
`authorizationFacts` fence is configured is refused as `identity_ineligible`; the storage adapter's
own missing-fence warning does not fire while the team fence is present, so the team fence warns
once itself, through `warn` (default `console.warn`), naming the fact types. Wire the inner fence
whenever roles are mapped.

Both directories and both fence builders treat subjects of type `"user"` as team members by default;
pass `subjectType` if your individuals use another type. A team subject has no teams. Any other
subject type makes `teamsOf()` throw `TeamDirectoryError` (`UNSUPPORTED_SUBJECT_TYPE`), so a
directory configured for the wrong individual type fails every request closed instead of silently
dropping every team. If your identity adapter has several individual types and only one belongs to
teams, wrap the directory and answer `[]` for the others yourself. The team fence refuses a
team-set fact for any other subject type, so also wrap `revalidateAuthorizationFacts` to drop
those subjects' team-set facts when their `teamIds` is `"[]"` before calling the team fence.

Better Auth's `teamMember` has no organization column. Its `team` table is keyed by its primary key
`id` alone (text, or uuid or integer with `advanced.database.generateId`), so a team ID names one
team across every organization, and `betterAuthTeamTables()` declares `teamIdsGloballyUnique: true`.

Defaults match Better Auth's model and field names: `team(id, organizationId)` and
`teamMember(teamId, userId)`. Pass `teamTable`, `teamMemberTable`, and `fields` if you renamed them.
Add an index on `teamMember("userId")` if your Better Auth schema does not have one. Better Auth's
`teamMember` has no unique `(teamId, userId)` constraint; the directory and the fences both treat a
duplicated pair as one membership, and the fence locks every duplicate. Better Auth
removes `teamMember` rows with the team; a user removed from the organization loses team access
anyway, because `withTeams()` asks the base identity adapter first.

## Team members

`TeamMemberDirectory` is a separate capability from `TeamDirectory` and `TeamRegistry`, so an
existing directory implementation stays valid without it. The PostgreSQL SQL directory
(`createSqlTeamDirectory()`), the Better Auth directory (`createBetterAuthTeamDirectory()`), and
the SQLite directory (`createSqliteTeamDirectory()` from `@rolebook/teams/sqlite`) all implement it
and return `TeamRegistry & TeamMemberDirectory`. For Better Auth this is exact: `team` carries the
organization, and `teamMember.teamId` references the team's globally unique ID, so one team's
members are an exact, organization-scoped page ordered by user ID. On SQLite,
`createSqliteTeamDirectory()` runs over any `ParameterizedSqliteExecutor` (including `bun:sqlite`
and `SqliteQueryExecutor`) with the same tenant rules. Strict listings with teams remain a separate
limit, on every backend: see [Listing with teams](#listing-with-teams).

`membersOf()` enumerates **direct directory membership**: the rows of the team-membership table. It
is not effective eligibility or access, and its count is not an exact count of the people a grant to
the team affects (a member may be ineligible in the tenant, hold the access another way, or be
denied by another grant).

```ts
let cursor: string | undefined;
let affected = 0;
do {
  const page = await teams.membersOf({
    tenantId,
    group: { type: "team", id: teamId },
    limit: 100,
    ...(cursor === undefined ? {} : { cursor }),
  });
  affected += page.members.length;
  cursor = page.nextCursor;
} while (cursor !== undefined);
```

`membersOf({ tenantId, group, limit, cursor })` returns the individual subjects that are direct
members of exactly this team in exactly this tenant, as `{ type: subjectType, id }`, for impact
counting (for example, how many people a grant to the team reaches):

- Ordered by subject ID as exact strings in the database's binary order (PostgreSQL `COLLATE "C"`,
  SQLite `COLLATE BINARY`), at most `limit`, an integer from 1 to 100; anything else throws
  `TeamDirectoryError` `INVALID_LIMIT`.
- Teams are flat: no team is ever returned and nothing is expanded. A membership row holds a subject
  ID of the directory's `subjectType`, so a row whose ID happens to equal a team's ID is that
  individual, never the team or its members.
- A team that does not exist in the tenant, one that exists only in another tenant, or a `group` of
  another type gives an empty exhausted page. The team ID must match exactly, as for `teamExists()`.
- A malformed row (an empty or longer than 128-character ID, or on SQLite a `NULL`, `REAL`, or
  `BLOB` value) fails the whole call with `TEAM_RECORD_INVALID`; nothing is skipped.
- Every query filters by the tenant on the team and, when the membership table has a tenant
  column, requires the membership row's tenant to match, as `teamsOf()` does. Every identifier comes
  from the validated table description, every value is a bound parameter.
- Identities are canonical text. Teams, tenants, and members are compared, deduplicated (before the
  limit), sorted and cursor-compared as one expression: on PostgreSQL, the column's text form
  (`::text`) under the binary `"C"` collation (supporting `text`, `varchar`, `citext`, `uuid`, and
  integer columns); on SQLite, `TEXT` and `INTEGER` values cast to `TEXT` under `COLLATE BINARY`
  (byte order in the database's text encoding, UTF-8 by default, including columns declared with
  `COLLATE NOCASE`). On SQLite, store text IDs (including leading-zero strings like `"007"`) in
  `TEXT` columns: an `INTEGER`-affinity column coerces `"007"` to `7` on write, so lookups for
  `"007"` will not match it. The canonical spelling is what the database prints: an integer without
  leading zeros or sign (`7`, not `007` or `+7`), a lower-case hyphenated UUID on PostgreSQL, and
  text exactly as stored (case and Unicode normalization form are significant). The `group` ID,
  membership `team_id`, and tenant IDs match only that canonical spelling, as `teamsOf()` reports
  it: an alias (`007`, an upper-case UUID, another case of a `citext` or `COLLATE NOCASE` ID) does
  not join and gets an empty exhausted page.
- For any subject and team, a subject's canonical ID is in the full traversal exactly when
  `teamsOf()` for that subject reports the team, against the same unchanged data and whenever
  `teamsOf()` does not throw. An alias the column would coerce (`007` for `7`) is never itself a
  member: only the canonical spelling is listed. Pages are live: with memberships changing between
  pages, the traversal is not a timeless inverse of `teamsOf()`.

**It does not authorize.** Like `teamsOf()`, it is a trusted server-side directory API: the caller
must decide whether the requester may see this team's members before calling it. **The cursor is
not sealed.** `nextCursor` is the last returned subject ID, and the next page starts strictly after
it; a cursor that is not a valid opaque ID throws `TEAM_RECORD_INVALID`. It is bound to nothing, so
never accept it from an untrusted client. `membersOf()` lists team membership only: it is not a "who
can access this resource" query and not a "what can this other person access" query.

## Application-owned tables (`@rolebook/teams/sql` and `@rolebook/teams/sqlite`)

Applications on Clerk, whose Organizations have no teams, or on any other identity provider keep
their own tables and use the SQL directory. The default table description is:

```sql
CREATE TABLE team (
  tenant_id text NOT NULL,
  id text PRIMARY KEY,
  UNIQUE (tenant_id, id)
);
CREATE TABLE team_member (
  tenant_id text NOT NULL,
  team_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (team_id, user_id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES team (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX team_member_user_idx ON team_member (tenant_id, user_id);
```

```ts
import { createPostgresTeamFences, createSqlTeamDirectory } from "@rolebook/teams/sql";

const tables = {
  team: { table: ["app", "team"], idColumn: "id", tenantColumn: "tenant_id" },
  member: {
    table: ["app", "team_member"],
    teamIdColumn: "team_id",
    subjectIdColumn: "user_id",
    tenantColumn: "tenant_id",
  },
};
const teams = createSqlTeamDirectory({ executor, tables });
const fences = createPostgresTeamFences({ tables, eligibility: lockEligibleSubjects });
```

`member.tenantColumn` ties each membership row to its team's tenant. Leave it out only when the
team ID column alone is unique across every tenant (for example, it is the team table's primary
key), and say so with `teamIdsGloballyUnique: true`; with neither, `createSqlTeamDirectory()`,
`createSqliteTeamDirectory()`, and `createPostgresTeamFences()` throw a `TypeError`. Without the
tenant column, a membership joins its team by team ID alone, so if two tenants could both have a
team `eng`, a member of one tenant's `eng` would count as a member of the other's.

On SQLite, import `createSqliteTeamDirectory()` from `@rolebook/teams/sqlite` with the same table
shape (`DEFAULT_SQLITE_TEAM_TABLES` by default) and any `ParameterizedSqliteExecutor` (including
`bun:sqlite` and `SqliteQueryExecutor`):

```ts
import { createSqliteTeamDirectory } from "@rolebook/teams/sqlite";

const teams = createSqliteTeamDirectory({ executor: sqliteExecutor });
```

With a non-text team ID column (uuid, integer, citext), the lookups compare `id::text`, which an
index on `(tenant_id, id)` narrows by tenant only. If a tenant has many teams, add an expression
index on `(tenant_id, (id::text))`.

For Clerk, keep these tables in your application database (for example, maintained from your own
team UI or a webhook-fed projection) and pair them with `@rolebook/sharing-clerk`; the same
database-local fence caveats as Clerk workspace membership apply.

## Fences

`createPostgresTeamFences()` (and its Better Auth form) returns `lockEligibleSubjects` and
`revalidateAuthorizationFacts` for `createPostgresSharingAdapter()`:

- Team subjects in `requiredEligibleSubjects` (a team being granted, or accepting an invitation on
  its behalf) must exist in the tenant under exactly their canonical ID; the team row is locked
  `FOR SHARE`. Other subjects go to your existing eligibility fence.
- Team facts are rechecked by joining the membership to its team in the tenant, locked
  `FOR SHARE`, so a concurrent removal from the team serializes with the mutation the membership
  authorized. A subject's membership facts without its team-set fact are refused as stale or
  forged.
- Team-set facts are checked for tenant, subject type, team type, and a canonical `teamIds`, then
  the subject's teams are read again with the directory's own query on the transaction. A
  different set makes the fence return `"conflict"`: the adapter rolls back with nothing written
  and returns `conflict`, and the sharing module retries from a fresh principal. No lock is needed:
  the transaction is `SERIALIZABLE`, so a join committed before its snapshot is read here, and one
  that commits later is validly ordered after the mutation.
- Other facts go to your existing fact fence, and are rejected without one. A `"conflict"` from it
  is passed through.

The in-memory adapter has no transactions; configure its `fenceEligibleSubjects` and
`revalidateAuthorizationFacts` with the same rules for tests. Its fact fence has no conflict
outcome, so it refuses a changed team set instead.

## Deleting a team

When a team is deleted, `teamsOf()` stops returning it and `teamExists()` says it is gone, so its
resource memberships grant nothing, its pending invitations can no longer be accepted, and it cannot
be granted again. Its stale membership rows stay until an application cleans them up with
`revokeMember` (which needs no eligibility).

**Known limitation:** nothing enforces that a deleted team's ID is never reused. A new team created
with the same ID in the same tenant would inherit the old team's stale memberships. Use random team
IDs (Better Auth does), or revoke a team's memberships before deleting it.

## Upgrading

These configuration and behavior changes are breaking:

- **Every team-wrapped principal carries a team-set fact, and custom fences must handle it.**
  `withTeams()` now adds a `TEAM_SET_AUTHORIZATION_FACT` to every eligible individual, including
  one with no teams, and the sharing module sends it with every mutation. `createPostgresTeamFences()`
  and `createBetterAuthTeamFences()` handle it. A fence you wrote yourself, such as a SQLite team
  fence or a memory-adapter fence in tests, must recognize the type, read the subject's current
  team set inside the write transaction, and compare `encodeTeamSet(currentIds)` with
  `fact.values.teamIds`: return `true` when they match and `"conflict"` when they differ (the
  storage adapters now accept that result and restart the mutation). It must also refuse
  membership facts whose subject has no team-set fact. A fence that does not know the type rejects
  it, so every mutation from a team-wrapped principal fails closed with `NOT_TENANT_MEMBER`.
  Configure `teamSetFactType` on both `withTeams()` and the fence if you renamed the fact types.
- **A membership table without a tenant column must be acknowledged.** A `SqlTeamTables` with no
  `member.tenantColumn` now makes `createSqlTeamDirectory()` and `createPostgresTeamFences()` throw
  unless it sets `teamIdsGloballyUnique: true`. Add the tenant column, or set the flag if your team
  IDs really are unique across tenants. `DEFAULT_SQL_TEAM_TABLES` and the Better Auth helpers
  already resolve it. A `subjectType` equal to the `teamType` also throws.
- **An unknown subject type throws.** `teamsOf()` from the SQL and Better Auth directories throws
  `UNSUPPORTED_SUBJECT_TYPE` for a subject that is neither the configured `subjectType` nor a team,
  where it used to answer `[]`. Check that `subjectType` matches your identity adapter's individuals.
- **Team IDs must be canonical.** Granting or inviting a team under a spelling other than the
  database's canonical text of its ID now fails with `NOT_TENANT_MEMBER`. Memberships already
  stored under such a spelling never applied to anyone, including any deny. Find them by comparing
  each team-subject membership's `subject_id` with `id::text` of the team table, then revoke them
  and grant the canonical ID.

## Testing

`sharingTeamsContract()` in `@rolebook/sharing-testkit` runs the team rules against any adapter.
This package runs it against the memory adapter and, through PGlite, the PostgreSQL adapter with
both directories. The PGlite suite also commits a team join between a mutation's preflight and its
write transaction and checks that the mutation restarts and meets the joined team's deny. `tests/postgres.contract.test.ts` runs it against a real PostgreSQL server when
`ROLEBOOK_POSTGRES_TEST_URL` is set (`ROLEBOOK_REQUIRE_POSTGRES=1` makes a missing URL fail), and
also proves that a team-membership removal waits on the `FOR SHARE` lock held by a mutation
that membership authorized.
