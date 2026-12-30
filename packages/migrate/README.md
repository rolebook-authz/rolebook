# @rolebook/migrate

Strict, read-only migration planning for Rolebook: an import planner for application role tables,
plan diffs for idempotent apply and rollback, and a shadow comparison that reports cutover
readiness. Every export is a pure function or an in-memory object. Nothing here reads files, opens
connections, writes to a store, or changes what any application enforces.

```ts
import { planRoleTableImport } from "@rolebook/migrate";
import { definePolicy } from "@rolebook/core";

const policy = definePolicy({
  resources: { document: { actions: ["read", "write"] } },
  roles: {
    editor: { scope: "document", rules: [{ effect: "allow", permission: "document:write" }] },
    viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
  },
});

const result = planRoleTableImport({
  policy,
  importId: "roles-2026-11",
  rows: [
    {
      subject: { type: "user", id: "alice" },
      role: "editor",
      resource: { type: "document", id: "d-1" },
    },
  ],
});
if (!result.ok) console.log(result.issues); // [{ code: "ROW_REJECTED", line: 1 }, ...]
```

## Planning a role-table import

`planRoleTableImport` turns application rows `{ subject, role, resource }` into assignments under an
existing policy. A supported row means a direct role membership on exactly its resource
(`appliesTo: "self"`). Each row goes through Core's `prepareAssignments` for its shape and is
checked against the validated policy: an unknown role, a role whose scope type differs from the
row's resource type, a malformed reference or any extra key is `ROW_REJECTED`, and a role whose
effective rules (inherited rules included) target another resource type is `ROW_NOT_SELF_ONLY`.
Either refuses the whole import with the 1-based row index; the self-applicable part of a role is
never imported alone. Identical rows collapse.

Bounds: at most `MAX_PLANNED_ASSIGNMENTS` (100,000) rows (`TOO_LARGE` beyond), and at most 256
distinct assignments per subject (`ASSIGNMENT_LIMIT`). `MAX_PLANNED_ASSIGNMENTS` (100,000) was
accepted by the owner as a protective starting limit, not a performance guarantee; raising it later
requires memory and timing measurements. At most 128 issues are returned, with `truncated: true`
when there were more. Issues carry a code and an optional 1-based row index, and never any source
text.

The plan is all or nothing and deterministic. It carries the given policy object itself, unchanged.
`sourceDigest` is the SHA-256 of the canonical JSON covering the policy digest and the canonical
rows, so row order and duplicate rows do not change it. `policyDigest` is the SHA-256 of the
canonical JSON `{ version, policy }`, where `version` is the policy's label or `null` and `policy`
is Core's `canonicalPolicyJson`. Each assignment's `recordId` is the SHA-256 of the canonical JSON
`{ importId, assignment }`, and assignments are sorted by it. Because `recordId` does not include a
tenant identifier, callers in multi-tenant stores must key stored records by
`(tenant, importId, recordId)`.

## Applying and rolling back

This package performs no writes. The caller applies the plan's policy and assignments together, in
one transaction of its own store. `diffImportPlans(applied, next)` returns the records to `create`
and `remove`, compared by `recordId`, and `policyChanged` with `fromPolicyDigest` and
`toPolicyDigest`: identical assignments under widened role rules report `policyChanged: true`. With
no applied plan, `fromPolicyDigest` is absent, `policyChanged` is true and every record is created.
A plan diffed against itself is empty. Both plans must carry the same `importId`. Diff and rollback
throw `TypeError` if the policy digest, a record ID or the complete set of assignments covered by
`sourceDigest` fails validation. A saved plan can reorder records and JSON keys safely. Keep approved
plans in trusted storage because these checks cannot authenticate a replacement plan.

`rollbackOfImportPlan(applied)` lists every assignment record the import owns and nothing else.
Records of different imports never share an id. Rollback does not restore whatever policy the
caller ran before the import.

The [application-owned SQLite recipe](https://github.com/rolebook-authz/rolebook/tree/main/packages/migrate/examples) demonstrates atomic apply, revision
checks, ownership-safe rollback and unrelated-policy protection using only public package APIs.
It is tested separately and is not included in the published library.

## Shadow comparison and cutover

`createShadowComparison({ policy, maxSamples, runId })` compares Rolebook's decisions (the real Core
`check`) with a legacy system's for the same requests. It never enforces, and `compare` never
throws. `runId` is 1 to 128 characters of `[A-Za-z0-9._-]`; never reusing one is the caller's duty.

Each `compare` takes a comparability envelope:

- `{ kind: "attested", rolebookSnapshot, legacySnapshot, rolebookTime, legacyTime }`: the caller
  states that both systems decided over the same trusted facts at the same logical time, named by
  opaque identities (1 to 256 printable ASCII characters, no spaces). Different snapshots are
  `snapshot_mismatch`, different times `time_mismatch`. The library does not verify the statement.
- `{ kind: "noncomparable", reason }` with `missing_input`, `stale_snapshot`,
  `unsupported_semantics`, `nonreplayable_facts` or `unknown_legacy_result`.

A missing or malformed envelope is `invalid_provenance`, a legacy `"unknown"` under an attestation
is `unknown_legacy_result`, and any other legacy value is `invalid_legacy_result`. These are counted
by reason in `noncomparable`, excluded from `compared`, and never retained. Only `ALLOWED`,
`NOT_GRANTED` and `EXPLICIT_DENY` are comparable decisions. Every other Core code (such as
`INVALID_REQUEST` for an undeclared action, which a boolean equivalence test simply counts as a
denial) and any evaluator exception is a Rolebook error, counted as
`rolebook_error_legacy_allow` or `rolebook_error_legacy_deny` by the legacy outcome.

Mismatches and errors are retained as samples, at most `maxSamples` (1 to 10,000), with stable
per-run `sampleId`s (1-based, in the order the comparisons finish, counting every bucket). A sample holds only fresh
frozen `{ type, id }` copies of the subject and resource references, the permission (Core's decision
permission when there is one), the bucket and the id; a reference or permission that is not valid
under Core's grammar is `null`. Counts keep counting when retention is full, and `dropped` records
the rest. A report carries the `runId` and the policy's `policyDigest`.

Every counter is exact. A comparison counts at most `Number.MAX_SAFE_INTEGER` calls; a call past
that is ignored (it never throws) and the report's `saturated` flag becomes true, so its counts are
never silently rounded and the report is never ready.

`assessCutover` is a report, never a switch. A false-allow acknowledgment names the run id, the
policy digest and the sample id; another run's or another policy's sample does not count. The
report is validated whole (shape, safe non-negative counters with no negative zero, sample
identities, and every sum it relies on: the total of all calls, the comparable denominator, the
noncomparable reasons, each bucket's samples plus drops, and the effective false-deny total, each of
which must itself be a safe integer); malformed evidence blocks readiness. Its `blockers` come from this fixed set, in this order:

| Blocker | Condition |
| --- | --- |
| `malformed_report` | the report is malformed (reported alone) |
| `malformed_acknowledgment` | an acknowledgment is malformed, or the list has holes, extra keys or an impossible length |
| `counter_saturated` | the comparison reached its counting limit and ignored later calls |
| `nothing_compared` | `compared` is 0 |
| `false_allow_unexplained` | a `false_allow` sample has no matching acknowledgment |
| `false_allow_dropped` | a `false_allow` was not retained |
| `false_deny_over_budget` | `false_deny` plus `rolebook_error_legacy_allow` exceeds `falseDenyBudget` |
| `<bucket>_disposition_missing` | `false_allow`, `false_deny`, `noncomparable`, `rolebook_error_legacy_allow` or `rolebook_error_legacy_deny` has a non-zero count and no non-empty disposition |

`ready` is true only when `blockers` is empty.

## Checking Casbin files

`analyzeCasbin({ model, policy })` from `@rolebook/migrate/casbin` takes the text of a Casbin model and
its policy CSV and reports whether they have the domain role shape the
[Casbin guide](https://rolebook.dev/docs/migrating-from-casbin) covers. It reads both only as text: it
runs no matcher, decides no request and plans no import. Any string is answered with a frozen,
deterministic report, and anything but a string throws `TypeError`.

```ts
import { analyzeCasbin } from "@rolebook/migrate/casbin";

const report = analyzeCasbin({ model: modelText, policy: policyText });
if (report.status !== "recognized") console.log(report.findings); // [{ code, severity, source, line }]
```

The `status` is `recognized`, `review_required` or `refused`. The report also has the `profile`, a
SHA-256 digest of each text, totals, at most 128 findings and `truncated`. A finding is a fixed code
with a place, and never text from the files. `CASBIN_LIMITS` holds the bounds, and input past any of
them is always refused. The digest of a text over its size limit covers only the whole characters within
that limit, so it does not identify the file. **A report never authorizes a cutover**, whatever its status. The
[migration page](https://rolebook.dev/docs/migrate#check-casbin-files) lists the exact profile and
every finding code. The `rolebook migrate casbin` command runs the same check on files.

## Planning a Casbin import

`planCasbinImport({ model, policy, importId, resourceType, domainType? })` plans files that `analyzeCasbin`
recognizes, and refuses everything else. It resolves the role links inside each Casbin domain, never across
domains, and returns one Rolebook policy with an `ImportPlan` for each domain.

```ts
import { diffImportPlans } from "@rolebook/migrate";
import { planCasbinImport } from "@rolebook/migrate/casbin";

const result = planCasbinImport({
  model: modelText,
  policy: policyText,
  importId: "reports-1",
  resourceType: "report",
});
if (!result.ok) console.log(result.issues); // [{ code, severity, source, line, guidance }]
else
  for (const { domain, plan } of result.plan.tenants)
    applyToTenant(domain, diffImportPlans(appliedPlanOf(domain), plan));
```

- Each distinct effect and action is one role, such as `allow_read` or `deny_edit`. Each user gets a `self`
  assignment for every permission their roles reach in a domain, denies included.
- The subject is `{ type: "user", id: "user:ana" }`, the resource ID is `JSON.stringify([domain, object])`, and the
  parent is `{ type: domainType, id: domain }`. `domainType` defaults to `tenant`.
- Bind a user with one tenant's assignments only, and store each tenant's records under that tenant. A domain
  without assignments still has a plan. Roll back a domain that is no longer in the files with its earlier plan.
- It is all or nothing. Past 128 UTF-16 code units in an ID, 128 actions, 128 roles, 256 assignments for one user in
  one domain, 100,000 assignments, 1,000,000 steps, or 67,108,864 UTF-16 code units of indented JSON, the whole import
  is refused. Every domain's plan repeats the policy, so many domains count. Nothing is truncated or dropped.
- A refusal has the report and redacted issues, and no part of a plan. `CASBIN_PLAN_ISSUE_GUIDANCE` explains each
  code, and `CASBIN_PLAN_LIMITS` holds the limits. A wrong argument throws `TypeError`.

**A plan never authorizes a cutover.** Review it and compare decisions in shadow first. The
[migration page](https://rolebook.dev/docs/migrate#plan-a-casbin-import) has the full mapping and every code. The
`rolebook migrate casbin --emit-plan` command runs the same planner on files.

## Runtime

Hashing uses the synchronous `createHash` from `node:crypto`, as the other hashing packages in this
repository do, so this package runs on Node 24 or later and Bun. It is not claimed for browsers,
Deno or Workers. Its only dependency is the `@rolebook/core` peer.

## Publication status

The package name is `@rolebook/migrate`; public npm publication is deferred while the source
repository remains private. Provenance remains required. Checkout/build examples do not imply
registry availability. See [RELEASING.md](https://github.com/rolebook-authz/rolebook/blob/main/docs/RELEASING.md).
