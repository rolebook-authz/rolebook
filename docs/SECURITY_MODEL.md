# Rolebook security model

Rolebook is an embedded authorization decision library. An application binds a subject,
scoped role assignments, and trusted request context to a policy, then checks a concrete action
against a concrete resource. Rolebook evaluates those supplied facts locally and returns an
allow or a coded denial.

Rolebook is not an identity system, a resource database, or evidence that the supplied facts
are true. This document defines the boundary that an integrating application must preserve. It
is not an external security audit or certification.

## Trust boundaries

The application is responsible for establishing, before binding or checking:

- The subject's canonical `type` and `id` from an authenticated identity.
- Role assignments, including their subject, scoped resource, and descendant applicability.
- The requested resource and ordered ancestry, loaded through an authoritative, tenant-scoped
  application path.
- Context facts, including their freshness and whether a client may influence them.
- The policy version selected for the request. With `@rolebook/sharing`'s versioned constructor,
  the sharing layer selects that version from the policy store and reports it on the decision.

Whoever can call `policies.*` or `customRoles.*` can change every tenant's access. Rolebook
records `actor` in the policy audit but does not authorize it. The connector must authenticate and
authorize the console before calling these APIs. Tenant actors must never reach them.

The policy store is authority data with the same standing as membership rows: it lives in the
customer database; write access to its tables is write access to policy.

Before the first `publish` (and before the first custom-role `define`), every process that writes
sharing state must run adapters built with `fencePolicy` (and, for writers,
`createVersionedSharing`). A process left on an unfenced adapter can commit under a superseded
policy; Rolebook cannot detect it. The policy-store tables live in the same database as the
sharing tables, the store and every fence use the same `tablePrefix`, and the fence reads only
through the mutation transaction's executor.

Rolebook treats those values as input. A decision says only that the supplied policy and facts
matched; it does not prove identity, tenancy, membership, ownership, resource existence, or
the freshness of a policy or context value.

The [PostgreSQL authorized key reader](site/sharing-postgres/authorized-keys.mdx) runs trusted
application SQL inside its read snapshot. The application must constrain each query and join by
tenant and allowed resource IDs, including an empty set. The query handle cannot enforce those
predicates or restrict what a SQL function reads. A container grant covers only content the
application explicitly protects by that container. Keep keys and rows private until the read
promise resolves so a failed expiry check, identity recheck or commit cannot disclose them.

Application-selected IDs and direct membership restrict the resources Rolebook checks. Neither
grants access. Use only the IDs returned in `tx.resourceIds` for the query. Missing and denied
inputs are both omitted, and reads with caller-selected IDs suppress candidate counts that
could reveal existence. A direct membership must remain live through the final expiry check
even when the permission comes from another assignment.

### Audit reads by Rolebook Console

With the connector's `auditRead` option, the console can read the Sharing audit table, one tenant and
one resource type at a time. See [Audit reads](site/connect-to-rolebook-console.mdx#audit-reads).

- **The application authorizes the read, not Rolebook.** `isTenantEnabled` and `auditRead.authorize`
  must both answer `true`, before the read and again before the page is released. The console's
  signature proves which console asks; it grants nothing.
- **That authority is wider than `auditHistory()`.** It covers every stored row of the tenant and
  resource type in the range, including deleted resources and earlier incarnations of an ID.
  Permission to inspect the resource that has an ID today is not enough to answer `true`.
- **What crosses to the console is an allow-list:** the event's delivery ID, tenant, resource type and
  ID, actor, action and time, and the subject, invitation ID and move tenants where the row has them.
  Invitation tokens, email addresses, idempotency keys, stored event IDs, incarnation and lineage data
  and plan digests cannot cross. The cursor is sealed and has one length, so it does not reveal the
  position it holds.
- **Errors are redacted at the connector.** No database message, statement or row reaches an answer,
  an event or a log. The application sees only a reason code in the `audit_read` event.
- **The console stores none of it:** no copy, cache, hash, checkpoint or gap record.
- **Events that name another tenant** are withheld unless the application allows that tenant too. There
  is no count of withheld events, and no field identifies one, the other tenant, the resource or the
  actor. This does not make a withheld event undetectable. An empty page that is not the last one
  proves at least one was left out, and short pages, the number of pages and the time they take are
  hints. Someone who may not know that such events exist must not be authorized to read that tenant.
- **The database must use UTF-8.** In some other encodings two different stored IDs convert to the same
  text, so two tenants could read as one. The reader refuses every other encoding.
- **Limits on page size, rate, concurrency and time are safety limits, not tiers.** They hold per
  connector instance. No plan sets how far back the history goes; only the application can, with
  `maxLookbackMs`.

## Resource provenance

`trustedResource(ref, ancestors, attributes)` makes an immutable caller-attested snapshot
suitable for a check. Its `TrustedResource` type and structural validation do not represent a
database row, external signature, or tenant proof, so they cannot establish provenance on their
own. A type-correct ancestor ID is only caller-supplied data, not evidence of a relationship.

Load a resource through an application query scoped to the authenticated tenant, construct the
snapshot from that result, and pass immediate-parent-to-root ancestry in the policy's declared
type order. Never treat a client-provided resource identifier, attributes, active-workspace
selection, or claimed role as authorization proof. A structurally valid resource from another
tenant is still the wrong input.

A registered list source fixes its tenant column, key codec, permission, point facts and ancestry. The authenticated server supplies tenant and actor and resolves complete authority on the executor’s read-only snapshot at its database instant. The result contains exactly the ordered keys granted by Core within the filtered tenant universe, subject to the stated page boundary. An invalid binding or malformed resource fails the operation. A sealed continuation binds a seek position to the request scope. Each use resolves authority anew.

Database lists require evidence that every mapped row is a valid whole Core resource, including its unread attributes. Scope identity, presence and every relevant observation partition the tenant universe. Core decides each class with the complete binding. A failed proof or class overflow refuses the plan. A cursor binds both requested and resolved strategies. A change of strategy requires a fresh traversal.

An application-owned relationship must be locally authoritative at the same snapshot and instant as the binding. The operator fixes identity namespaces, actor type, direction, terms and time bounds. Canonical IDs and same-tenant correlation are mandatory. Each marker requires unique true readiness, maintained atomically with the data. A stale marker cannot certify a mirror. Incomplete authority fails even for an unused fact, empty universe or missing key. With complete coverage, absence yields present false for a boolean relationship and an omitted attribute for a scalar lookup. A qualifying row with SQL NULL yields present null. Invalid identities and missing evidence always fail closed.

A private scalar lookup requires pinned immediate uniqueness on a nonempty subset of tenant and endpoints before term and time filtering. This preserves one contribution per root across multiple joins. It cannot certify completeness. The same qualified value reaches point checks and list decisions. All filtered roots need validity evidence even for unobserved scalar values and denied prefixes. A point validates only its own scalar values. The lookup grants no disclosure of relationship columns.

The operator attests the mapping and the completeness of authority reads, and approves disclosure through filters, ordering and scan progress. See [Authorized lists](site/authorized-lists.mdx) for deployment, cursor key management and the validity pass.

Selecting or projecting fields requires the operator to approve disclosure of each dimension’s presence, absence and registered values through every authorized referencing row, including filters, search, ordering and aggregates. A dimension that needs its own authorization check is ineligible. Search materializes the authorized tenant-correlated joins before building document vectors or ranks. This can require a full scan and temporary storage. A base-table GIN index cannot serve the outer match.

Checked projection validates the same universe as a checked page and fetches only the granted tenant keys in that snapshot. Missing, extra or duplicate keys invalidate the result. List, projected page and database select tokens are separate. A projected page advances over consumed denials. Select advances on emitted grants and binds its shape, including hidden order, aliases and search. Rank uses native float32 scores promoted exactly to float8. Mutable joins, ranks and ordering can cause omissions or repeats on a live traversal. A successful commit precedes every disclosure.

Search configurations, dictionaries and their files must remain under operator control. The executor checks the reader’s privileges, pins the catalog mapping and admits builtin parsers and only the builtin `simple`, `synonym`, `ispell` and `snowball` dictionary templates. A thesaurus can invoke a second dictionary outside the pinned mapping, so registration rejects it. The operator must also exclude writes by other application roles. Drain operations before changing search behavior, rebuild any affected indexes, bump the source revision and register again. Catalog checks cannot detect a file replacement. A vectorization error on an authorized document can abort the search with `TRANSACTION_FAILED`, even when a shape filter would exclude it.

An authorized-list conformance case enumerates the tenant’s filtered universe independently and checks every resource using the point endpoint’s authority and loader. The case compares keys, order, totals and failures. A passing fixture establishes agreement on its inputs. Shared joins or shared fact loaders can conceal a fault on both sides.

## Core invariants

For a policy that compiles successfully, Rolebook enforces these evaluation invariants:

1. A check request names a concrete `resource:action`; wildcards are accepted only in policy
   rules.
2. A role assignment applies only when its subject matches the bound subject or one of the
   binding's flat group principals, and its scope is the checked resource or an explicitly
   allowed resource ancestor. Scope is inclusive:
   `appliesTo: "descendants"` covers the named scope resource itself as well as its descendants,
   while `appliesTo: "self"` covers only the named resource.
3. Resource ancestry must be bounded, ordered, and consistent with the policy's declared
   parent types. A type declared `recursive: true` may repeat as a contiguous run of distinct
   same-type ancestors (`core.recursive-ancestry/1`); the run still counts against the
   16-ancestor limit and must continue to the root type, and a repeated reference is refused.
   Inside such a run Rolebook cannot detect an omitted ancestor, so completeness of the chain is
   a caller obligation of the same kind as ID authenticity. A policy without the flag accepts and
   refuses exactly the chains it did before.
4. A role may contain rules for its scoped resource type or declared descendants. Rules for an
   ancestor or unrelated resource type fail policy compilation because they can never apply.
5. A rule matches only when its permission, optional condition, and optional field constraint
   all match. A known false condition matches neither effect; an unknown condition never matches
   an allow and conservatively matches a deny. Field patterns are dot-separated paths in which `*`
   matches exactly one segment and `**` matches zero or more. A field-restricted allow matches only
   a requested field that one of its patterns matches exactly, so it never authorizes a request
   without a field. A field-restricted deny matches a request without a field, and a requested
   field that equals, is an ancestor of, or is a descendant of some path one of its patterns
   matches, because reading that field may expose the restricted path. A deny on
   `metadata.secret` therefore matches `metadata` and `metadata.secret.value` but not `title` or
   `metadata.public`, and a deny pattern that starts with `**` matches every field. An explicitly
   `undefined` field is treated as an omitted field.
6. Matching deny rules are evaluated before matching allow rules. Inherited rules retain their
   effects; there is no implicit elevated-role bypass or action-level implication.
7. Subject identity and resource identity are supplied through reserved canonical fields. Their
   attribute bags cannot replace `type` or `id` during condition evaluation.
8. Dynamic map access uses own properties. Unsafe prototype-key paths and accessor properties
   are rejected during snapshotting and validation.
9. Policy, binding, check request, resource, context, and condition values are copied into immutable,
   JSON-like snapshots with finite numbers. Cycles, sparse arrays, accessors, and unsupported
   object shapes are rejected or denied. Snapshotting reads captured own data-property descriptors
   into native containers before validation, so subclass methods and changing property getters are
   not evaluation inputs. An explicitly `undefined` value inside a snapshot is rejected like any
   other non-JSON value; only the optional top-level `context`, `principals`, and `field` slots
   treat `undefined` as omitted.
10. `check()`, `enforce()`, and `explain()` run one decision path; explaining only observes it,
   is bounded, and does not change the decision. `check()` and `enforce()` build no trace.
   `{ detail: "conditions" }` adds condition trees, read only after the request snapshot is fixed.
   They record fact paths and rule identifiers, not runtime values or policy literals. The rules
   that do not decide the request share a budget of 256 condition-tree nodes in evaluation order;
   the deciding rule's tree, itself at most 256 nodes, is always retained whole beside them, so one
   explanation holds at most 512 nodes. A deciding rule beyond the 64-entry trace cap is still
   omitted, as `traceTruncated` reports. Options are inspected without invoking accessors. Only a
   plain object whose single own enumerable data property is `detail: "conditions"` selects
   condition detail; `{}` and `{ detail: undefined }` select the rule-only trace. Every other value,
   including one with an extra key, a non-plain prototype, an accessor, or one whose inspection
   throws, also yields the rule-only trace and sets `optionsRejected: true` on the explanation, and
   is never treated as an evaluator fault. Do not return a detailed explanation to an unauthorized
   caller.
11. The complete supplied assignment collection is validated before entries are filtered by
    subject or resource applicability. A malformed assignment, unknown role, or role/scope
    mismatch denies the binding even if that entry would not otherwise participate in a check.
12. Group principals are flat and bounded. A binding carries at most 64 distinct principals, none
    equal to the subject, each with the subject grammar; a malformed list denies the binding.
    Principals are compared with assignment subjects and never expanded, so group nesting,
    recursive subject sets, and membership graphs cannot be expressed. Deny precedence spans
    every applicable assignment from the subject and every principal. Decisions and traces name
    the contributing group in `via`.
13. A binding may reuse a copy Rolebook itself produced through `prepareAssignments()` rather than
    copying it again. Reuse is confined to values this library made, which are deeply frozen and
    therefore cannot have changed since; it is further confined to the same snapshot profile and
    to a position no deeper than the profile allows. It skips only the copy: every reused entry is
    validated on every bind, and the assignment-count and node budgets are enforced across reused
    and freshly copied entries together. A caller cannot register a value, and no reused value can
    enter a decision that its original would not have entered.
14. `permittedFieldsOf()` and `projectAllowedFields()` add no evaluation semantics. Each declared
    concrete field is decided by the authorizer's own single-field `check`, against one frozen
    resource snapshot shared by every field. Any structural decision code on any field fails the
    whole call closed with no fields. Projection reads only allowed, declared leaves, never a denied
    path or a getter, and refuses a leaf that holds an object, so no undeclared child is copied.
    The record must come from the same authoritative row and version as the resource.

## Policy errors and runtime outcomes

Policy compilation is a deployment-time operation. `definePolicy()` and `createAuthorizer()`
throw `PolicyError` (an `Error`) when a policy is malformed, internally inconsistent, or exceeds a
validation limit. Treat this as a failed configuration rollout: validate the policy before making
it available for requests. Its message starts with `Invalid Rolebook policy:` and ends with where
the problem is, for example `(role "editor", rule 2, condition /where/all/1)`; rule indexes are
zero-based, as in rule IDs. `error.location` carries the same `resource`, `role`, `rule`, and
`condition` values, and `error.code` is a stable classification from a closed set:
`MALFORMED_POLICY`, `MALFORMED_RESOURCE`, `MALFORMED_ROLE`, `MALFORMED_RULE`,
`MALFORMED_CONDITION`, `TOO_MANY_ROLES`, `TOO_MANY_RULES`, and `COMPILED_LIMIT_EXCEEDED`. Branch on
`code`, not on message text. Location names are policy keys, which the policy grammar already
restricts, so a message never carries a policy literal or other free text.

A fact reference is an operand that is exactly `{ "fact": "<subject|resource|context>.<path>" }`.
Any other operand containing an object with an own `fact` key, at any depth, fails compilation
with `MALFORMED_CONDITION`. That covers a mistyped root (`{ "fact": "subjct.id" }`), an invalid
path, an extra key beside `fact`, and a reference placed inside an array or object literal, where
references are never resolved. Accepting these as literal data would let a deny compare against a
constant that never matches and so fail open. The `PolicyLiteral` type rejects the same shapes at
compile time.

Binding and checking are fail-closed. Invalid subjects, assignments, resources, fields,
permissions, context, or unexpected runtime traversal failures return an
`AuthorizationDecision` with a denial code such as `INVALID_SUBJECT`, `INVALID_ASSIGNMENT`,
`INVALID_REQUEST`, `UNKNOWN_ROLE`, `RESOURCE_MISMATCH`, `EXPLICIT_DENY`, or `NOT_GRANTED`.
Where Rolebook can say which input was malformed, the denial reason names it in parentheses, for
example `(assignment 2 has a malformed scope)`, `(principal 1)`, or
`(unsafe value at attributes.title)`. A reason names positions and object keys only, never a
value, and every key it names has already passed the safe-name check. Reasons are diagnostics:
branch on `code`, not on reason text.
Runtime inputs are validated as complete envelopes: a binding, one-shot request, assignment,
assignment scope, or trusted resource carrying a key the schema does not declare is denied
(`INVALID_REQUEST`, `INVALID_ASSIGNMENT`, or `RESOURCE_MISMATCH` respectively) rather than having
the key ignored. Storage adapters treat the result of an eligibility fence or authorization-fact
revalidation callback as eligible only when it is literally `true`; any other value, including a
truthy string, fails closed.

`enforce()` returns an allowed decision or throws `AuthorizationError` containing the denial
decision. Applications must map that exception deliberately at their framework boundary. Do
not use exceptions, decision reasons, or traces as a substitute for an audit log.

Because an unexpected evaluator fault is reported to the caller as an ordinary `INVALID_REQUEST`,
it is indistinguishable from a malformed call. That is deliberate - a fault must not tell a caller
more than a bad request does - but it means an evaluator regression looks like client error.
`createAuthorizer(policy, { onInternalError })` takes an operator-side reporter for exactly this
case. It is diagnostics only: it cannot influence the decision, it is not called for ordinary
malformed input, and a reporter that throws or returns a rejected promise is ignored.

Policy names (resource types, actions, roles, fact segments, and field segments) use a strict
safe grammar because they participate in policy structure. Subject and resource IDs are opaque,
bounded, non-empty strings; they may be numeric or UUID-style and are never interpreted as
policy names. Dynamic `oneOf`, `noneOf`, and `containsAll` operands must resolve to non-empty
arrays. Empty string needles do not match string `contains`, `startsWith`, or `endsWith`, though
array `contains` retains ordinary element-membership semantics. Missing or malformed facts are
unknown and cannot match an allow, except that `exists` deliberately tests presence:
`exists: false` is a known match when its fact is absent.

## Governed sharing

A governance attachment (`GovernedSharing`) puts four membership commands behind an approval
quorum: `grantRole`, `changeRole`, `revokeMember` and `transferOwnership`. For those four, a direct
`execute` is refused (`governance_required`) inside the adapter transaction whenever a governing
rule applies or the rule cannot be read. The boundary an integrating application must preserve:

- **Self-removal follows revocation governance.** On a type with `allowLeave: true`, an
  eligible non-owner can leave their own live direct membership only when the role resolves
  and its full inheritance chain has no denies. The adapter checks `revokeMember` governance
  in the same transaction. A required approval blocks direct `leave`. Use a governed
  `revokeMember` request for the removal.
- **Invitations are not governed.** `issueInvitation`, `acceptInvitation` and `revokeInvitation`
  never consult the governance gate or the governing rule. They run on the direct path with its
  ordinary checks (`management.invitations`, the delegation ceiling, recipient matching), whether
  or not the resource is governed. An accepted invitation creates a membership with the invited
  role and membership expiry, and no approval is involved. On a governed resource, whoever holds
  the invitations management permission can therefore add members without a quorum. An
  application that relies on approvals for every new membership must keep that permission to the
  principals it would trust to add members on their own, or map it to a permission no role grants.
- **Requesters need no authority.** Any eligible tenant member may file a governed request against
  any resource ID. Authority comes from the approvers, whose standing is evaluated exactly as a
  direct check would evaluate it. On a type that does not inherit, a membership stored on a parent
  (for example, a project manager for a document) never counts toward a grant, change, revoke or
  transfer quorum on the child.
- **Existence is not disclosed.** A request against a resource ID with no live incarnation (no
  resource row, or sharing state never initialized or already deleted) is answered exactly as a
  request against a stale incarnation: `apply` refuses it (`REFUSED`, recorded as
  `INCARNATION_MISMATCH`), and any other decider is answered `UNKNOWN_REQUEST`, as for a caller
  without standing. Incarnation IDs are random and opaque, and only reads of the resource disclose
  them. A caller who already holds the live incarnation can learn the terminal outcomes of its own
  request, such as a prior-state mismatch or an ineligible target. The host's `governingRule`
  callback must answer independently of whether the resource exists. If it returns `"clear"` for
  an unknown ID, `request` answers `REFUSED` there and reveals the difference.
- **Membership expiry.** When a finite expiry is supplied, a governed grant or role change must
  carry an expiry in the future, as on the direct path (`null` grants permanent membership, or
  clears the expiry on a role change). One already past is refused at `request`. One that passes
  while the request waits is refused terminally when it would apply (recorded as `INVALID_REQUEST`),
  and an effect whose expiry is reached by the receipt instant is rolled back. An attempt that
  already applied still answers `APPLIED` on replay. For a grant, an expired row is not prior state,
  so the grant replaces it. A change must name a live membership, so an expired member is reinstated
  with a grant. A governed revoke names the stored row, expired or not, so an expired membership can
  be cleaned up exactly as on the direct path.

## Explicit non-goals

Rolebook does not authenticate users, issue sessions, store subjects or memberships, manage
invitations, load resources, provide transactional workspace lifecycle, persist audit events,
distribute policies, or execute accessible-resource queries. It also does not support arbitrary
relationship graphs, recursive subject sets, or unbounded cross-resource traversal. Flat group
principals are not an exception: the application supplies the subject's groups as data, and a
group never contributes further groups.

Bounded relationship model ([inherited access guide](https://rolebook.dev/docs/sharing/inheritance)):
Core's `recursive: true` ancestry (`core.recursive-ancestry/1`, invariant 3) and Sharing's
inherited access (`sharing.inheritance/1`) are implemented. Inherited access is opt-in and bounded:

- **Opt-in per type.** A Sharing resource type inherits only with `inheritance: "ancestors"` in its
  configuration. `defineSharing()` refuses a type that is recursive or sits below a recursive type
  without it, exactly as before, and refuses the option on an adapter that has no inherited read
  path (the memory adapter, or any custom adapter). Only the first-party PostgreSQL and SQLite
  adapters serve inherited reads.
- **Managed chains only.** On a tenant whose hierarchy is enrolled and activated (through the
  actor-authorized hierarchy control facade), the chain comes from the managed hierarchy relation
  at the decision's one read point, never from the application's `ancestors`. A membership stored
  on an ancestor applies at that ancestor's scope (`descendants`); ownership never inherits. On a
  tenant that is not enrolled, an opted-in type is refused (`HIERARCHY_UNAVAILABLE`,
  `not_enrolled`), whatever ancestors the application supplies, rather than decided on a chain
  whose completeness cannot be proved. One refusal serves every flat route: a Sharing instance
  claims the storage of each opted-in type when it is constructed (one storage serves inherited or
  flat access in a process, never both; a conflicting instance throws), and the adapter refuses at the point a transaction
  proves the tenant flat, before any lookup, replay, journal read, candidate scan or inspection
  read, whatever policy is active and whether or not inherited reads were enabled. This is
  deliberately stricter than the contract, which lets opted-in types that do not reach a recursive
  type keep their flat contract. Every ancestor's
  resource must exist in the read's snapshot, and every stored subtree height must admit the
  chain. A named query on an enrolled tenant checks the admission and the inheritance binding
  before it scans, so a tenant that cannot be served refuses whether or not its filter matches.
- **Deny still wins.** An inherited deny applies to every descendant, and an explicit deny on the
  descendant itself wins over an inherited allow. The owner's recovery leaves out only memberships
  stored on the resource itself (contract OR-2): an ancestor's deny still binds the owner, and a
  group that holds rows on an ancestor is fenced like one holding rows on the resource.
- **Fail closed.** A missing, repeated, cross-tenant or cyclic chain row, a chain of more than 16
  ancestors, a stale policy or configuration generation, a quarantined tenant, or an unusable
  local identity is refused with a typed `HIERARCHY_UNAVAILABLE`; it is never a shorter chain or a
  flat fallback. Expiry is judged at every scope with the read point's one instant.
- **Activation is an authority change.** Every policy publish, tenant custom-role change, or
  configuration generation change invalidates the active admission until the tenant is activated
  again. On initial admission—or on readmission without a matching version 4 receipt-bound
  authority baseline (for example after an older receipt, quarantine release, authority epoch
  rotation, or a policy, custom-role, or configuration change that alters the admitted authority
  semantics)—activation refuses while any stored membership on a would-be inheriting scope
  carries a reaching allow. Once activation writes a version 4 baseline binding the admitted
  authority semantics to its receipt, subsequent generations whose authority semantics match
  that baseline exactly (including a configuration-generation label change that preserves the
  authority-semantics digest) may retain existing reaching grants during readmission; operators
  can scan a candidate beforehand with `previewPublishReadmission()` while the old generation is
  active. The configuration
  generation binds the hierarchy command map, the opted-in types and their member and ownership
  roles, public actions and management permissions. Every inherited read, strict listing page and
  enrolled command (replays included) refuses (`policy_incompatible`) when the evaluating
  definition's opted-in types or mapping differ from the ones the adapters were enabled with, or
  from the admission's inheriting types, and `activate` refuses a changed type set before changing
  anything. Ordinary `enroll` and `activate` refuse, after the actor decision and on the same
  transaction, when the tenant holds resources the hierarchy does not place (`unlinked_resources`).
  Initialized existing resources can be placed through the authorized adoption path
  (`enrollForAdoption()` and `adoptBatch()` while `building`, gated by a distinct
  `bootstrap.actions.adoption` permission), followed by inventory and `activate()` (see
  [Adopting existing resources](site/sharing/inheritance.mdx#adopting-existing-resources)).
  Sharing takes no lock on application tables: an atomic creation (row and initialization in one
  transaction) is ordered by the tenant barrier, and creating the row and initializing it in
  separate transactions is unsupported for inheriting types. An uninitialized out-of-band row
  blocks enrollment until it is initialized or removed, and blocks activation until it is removed
  (and any quarantine a read may have set must be released via `releaseQuarantine()`).
- **Governed inherited access.** An active admission must match the evaluating versioned Sharing definition before governance reads or writes state. Ancestor memberships participate in effect-time approval and their denies bind owner recovery. Fresh governed ownership transfers are refused at inheriting scopes. The governance binding defaults to refusing inherited invitation authority. Set `allowInheritedUngovernedInvitations` only when ancestor invitations may bypass approval.

- **Known operational limit: blocked readmission.** When a policy publish, tenant custom-role
  change, or configuration change alters the admitted authority semantics or otherwise lacks a
  matching version 4 receipt-bound baseline, re-activation
  refuses while a stored membership on an inheriting scope carries a reaching allow, and
  membership writes remain refused until the tenant is active, so blocking grants cannot be
  revoked in between. Recovery uses ordinary authorized operations—publishing a bridge generation
  that reproduces the last admitted authority semantics (or, when a bridge is impossible, a
  non-reaching policy), activating, revoking the blocking grants, and then publishing and
  activating the target—as documented in
  [Bounds and what is not supported](site/sharing/inheritance.mdx#bounds-and-what-is-not-supported),
  never an administrative bypass or flat fallback.
- **Descriptions.** `describeAccess()` decides inspection on the actor's own read before it reads
  every subject's chain memberships (bounded at 4096 rows), so an actor without access learns
  nothing. Its `inherited` section lists every live membership on every ancestor to an allowed
  inspector of the resource, including roles whose rules do not reach the resource's type; this is
  deliberate, and `management.inspect` should be granted with that in mind.

The SQL adapters' flat managed move still refuses recursive parent and child types. On an enrolled
tenant, managed delete and managed move run through the same hierarchy command engine as the
control facade's `structure.delete` and `structure.move` (links, heights, cycle and depth checks,
parent checks and the move proof) inside the protected write's transaction, with its target
decision, receipt and one final seal, when the protected adapter is given the deployment's
hierarchy control (`hierarchy` option); without it they refuse `enrolled`. A managed delete removes
a leaf only (`hierarchy_not_leaf` otherwise), and neither operation reaches the root position or
another tenant. Bounded nested teams, below, are not this
inheritance path.

Delegated workload and AI agent authority is opt-in and fail-closed, through `@rolebook/sharing`
together with `@rolebook/sharing-postgres` or `@rolebook/sharing-sqlite`
([delegated authority guide](https://rolebook.dev/docs/sharing/delegated-authority)). In process,
`checkDelegated()` decides a delegated check, and the SQL protected-write adapters' scoped writers
(`forScope(scope)`) execute the five delegated write profiles: `protected.update`
(`withAuthorizedTransaction`), `managed.update`, `managed.updates`, `managed.delete` and
`managed.move`. Over HTTP, `createDelegatedDispatch()` from `@rolebook/server`, passed to
`createSharingHandler({ delegatedDispatch })` and called through `client.delegated.*` in
`@rolebook/client` (or the Python, Go and Rust SDKs), serves seven opt-in operations: it can check
delegated authority (`sharing.delegated.check`), manage grants (`issueRoot`, `issueChild`, `narrow`,
`revoke`, `listGrants`) and recover a sealed attempt (`resolveOutcome`). No HTTP operation executes a
protected or managed resource write; that requires an in-process scoped SQL writer, or an agent run
(described below), which uses one. Core
(`@rolebook/core`) remains unchanged: a caller-supplied `onBehalfOf` value or bearer token is never
evidence of authority, and an autonomous workload can always be checked as an ordinary subject with
its own role assignments. When an application opts in to delegated authority
(`createDelegationGrantModel()`, `createDelegationFactRegistry()`, `createDelegationGrantService()`,
`checkDelegated()`, and the adapters' delegated write options):

- **Stored tenant-scoped grants only.** Authority comes only from stored rows loaded and locked
  inside the operation's authority transaction (`SERIALIZABLE` on PostgreSQL, `BEGIN IMMEDIATE` on
  SQLite) under the authenticated tenant. Request-supplied grant bodies, `onBehalfOf` claims, or
  bearer tokens are ignored.
- **Closed profiles, composed writes only.** A grant model names exactly the `(profile, permission)`
  pairs it delegates (`createDelegationGrantModel({ delegableOperations })`): `check` and the five
  write profiles above are all accepted, and a grant can bound only operations the model lists. A
  delegated write is executed only inside a protected-write adapter's own transaction, which
  resolves the chain, records the delegated outcome and commits the protected receipt together.
  Low-level chain validation (`discoverChain`, `lockChain`) and uncomposed write-outcome helpers
  are kept on an internal subpath (`@rolebook/sharing/internal/delegation`) so callers cannot
  compose a fail-open delegated write path from root exports.
- **Deny-only delegate composition.** The represented subject supplies the only positive `ALLOWED`
  from Core. Every delegate along the chain (root to leaf, ending with the authenticated actor) is
  checked by Core and can only continue (`ALLOWED` or `NOT_GRANTED`) or refuse (`EXPLICIT_DENY`);
  any non-ordinary Core code or missing decision from any party fails closed as `UNAVAILABLE`.
- **Bounded chains and attenuation.** Chains have at most two grants (a root at depth 0 issued by
  the represented subject with `maxOnwardHops` of 0 or 1, and at most one child at depth 1 issued
  by the root's delegate). Child bounds must stay within the parent's in every dimension (same
  anchor and incarnation in v1), re-checked at every resolution. Revoking a grant revokes its
  subtree; narrowing increments `revision`. Administrator issuance, delegate renunciation,
  administrator revocation, and delegating Sharing administration (members, invitations, ownership)
  are refused in v1.
- **Trusted receiving audience and anchor/incarnation provenance.** `createDelegationGrantService()`
  takes `receivingAudience` strictly from trusted service configuration; both the stored grant's
  audience and the caller's claimed `dispatch.audience` must match it. The four grant writes are
  bound to it too: `issueRoot` refuses any other requested audience, and `issueChild`, `narrow` and
  `revoke` answer a grant of another audience as they answer an unknown one, before any row is
  locked. Issuance (`issueRoot`,
  `issueChild`) and resolution (`checkDelegated`) require a transaction-bound `resolveAnchor`
  callback that verifies tenant ownership and live incarnation for every named anchor on every
  grant in the chain as well as the requested tuple resource and every ancestor, refusing foreign
  or stale-incarnation anchors at issuance and returning `UNAVAILABLE` on stored foreign or
  stale-incarnation dependencies at resolution.
- Keyed root and child issuance verifies the authenticated actor's current tenant eligibility before
  disclosing a replay or conflict. Grant bounds are canonical sets for replay. The issuance receipt,
  grant and audit event commit atomically.
- **Snapshot immutability, lock ordering, and static fact-class gating.** `checkDelegated()`
  snapshots and freezes policy, resource, and tuple once before any `await`, follows the fixed
  `discover -> eligible -> lock` order (revalidating that locked chain parties still match the
  fenced identities), and runs the static fact-class gate over the complete inherited closure of
  every reachable policy role before Core evaluation (returning `UNAVAILABLE` on any `session`,
  `requestDerived`, or unregistered fact path). Durable context is loaded only for gate-reported
  loaders under an explicit node cap and verified to contain every required loader's registered
  prefix.
- **Grant inspection.** `listGrants()` requires direct dispatch and lists a grant only when its
  tenant and audience match the authenticated tenant and the service's `receivingAudience`, and the
  authenticated actor is its represented subject or issuer. Each summary exposes only the grant ID,
  represented subject, issuer, delegate, revision, expiry and status. Cursor authenticated data
  binds the format version, tenant, actor type and ID, receiving audience and inactive filter.
  Like `narrow()` and `revoke()`, inspection skips the `eligible` check so subjects can inspect and
  revoke grants during identity provider outages. Hosts that bar deprovisioned users from inspection
  must enforce eligibility before calling `listGrants()`.
- **Diagnostic-only witnesses.** `DelegationWitness` (`rolebook/delegation-witness/v1`) carries
  only chain grant IDs, incarnations, revisions, and expiries (`chainExpiresAt`); it is
  non-authoritative metadata and must never be cached or reused as authorization evidence.

Agent runs (`createAgentRuns()` from `@rolebook/sharing/agent-runs`, over `agentRunAuthority()` of the
PostgreSQL or SQLite protected write adapter) bind one authenticated run of an agent to one stored root
grant ([agent runs guide](https://rolebook.dev/docs/sharing/agent-runs)):

- **The application authenticates the run.** It issues the run credential, and its `verifyRun` returns
  the tenant, audience, run ID, agent and restore epoch recorded when the credential was issued.
  Rolebook trusts that answer, issues no credential and cannot detect a wrong one. A run ID, an
  `AgentRunRef` or an attempt handle proves nothing.
- **The adapter's transaction owns the edit.** `update()` checks the run, the agent and the owner's
  current access, writes the managed fields, and records the receipt in one transaction of the
  protected write adapter (`SERIALIZABLE` on PostgreSQL, `BEGIN IMMEDIATE` on SQLite). No application
  or agent framework transaction encloses it, and `check()` is advice, not a permit.
- **Runs are isolated from each other.** An attempt is keyed and sealed for one run, invocation and
  restore epoch. Two runs with the same tenant, agent, owner, resource and invocation ID cannot check,
  write, recover or void each other's work. The generic writers, receipt lookup and
  `resolveOutcome` refuse a run's keys and handles.
- **Use a dedicated audience.** A run's grant is an ordinary stored grant. A generic grant service with
  the same `receivingAudience` and store would accept its ID from the run's agent, without the checks
  of `bind()`. Give the grant service behind agent runs an audience nothing else uses, and do not
  accept a run credential on generic routes.
- **Ending a run.** Stopping it, disabling the agent, an explicit deny on the agent, or removing the
  owner's access refuses the next new update. An invocation that already committed still replays its
  receipt. If a removed owner is added back before the run expires, the run works again, so stop
  their runs when you remove them.

What holds for each mandate request (`createMandateRequests()`;
[reference](https://rolebook.dev/docs/sharing/mandate-requests)), by which an agent asks the owner of
its run for a new mandate:

- **A request holds no authority.** It is stored as untrusted data: an operation, anchor, field and
  lifetime from the application's fixed catalog, and no free text. Tenant, owner, agent and audience
  come from the verified run and its stored grant.
- **The agent learns nothing about the target.** The next action depends on the catalog, the public
  result code and the attempt only. A submission resolves the target for the owner's later decision and
  stores what it found, but gives one acknowledgement for a target that exists, is missing, belongs to
  another tenant or is denied. The agent cannot read how a request was decided. It can infer that one is
  no longer pending, because `cancel()` then refuses and the run can file another request under
  `maxPendingPerRun`, but approved and rejected look the same. As for a check, a missing
  incarnation of an ancestor answers `UNAVAILABLE`. Response times are not equalized: loading a target
  that exists can take longer than finding none.
- **Only the owner of the run decides.** No administrator or approver can. Another user, run or tenant
  gets the answer of an unknown request ID. A review needs the same access as an approval, so it cannot
  show a target that the owner may not access. A queue entry does not name the target.
- **Approval checks everything at the moment it commits.** In one transaction it fences the resource's
  sharing state, the policy and the identities, locks the origin run's grant and then the request, and
  reads the database clock after the last lock. The owner must be allowed every requested operation and
  field, the origin run must be active, and the target must be the incarnation that the request was
  filed for. The deadlines of the request, the origin run, the new run and the owner's evidence are
  judged again at the instant the transaction is sealed, after the application's binding. The grant, the
  binding and the decision commit together or not at all.
- **What an approval locks on PostgreSQL.** The fence is a `FOR SHARE` lock on the target's row. In a
  tenant enrolled in a hierarchy it also covers the tenant's bootstrap authority row and its admission
  row, which every membership change made through the adapter updates, on an ancestor too. No ancestor's
  own row is locked, not even that of a hierarchy root. A revocation or deny that reaches one in another
  way, such as the application's own SQL, relies on `SERIALIZABLE` isolation alone: an approval can be
  ordered before it. Every check and write of the new run still enforces it.
- **One request issues at most one grant.** A decided, cancelled, lapsed or unknown state, a malformed
  row, or a request from an earlier restore epoch issues nothing. The grant's key is derived from the
  request ID and cannot be produced by `start()` or an application key.
- **An approval widens nothing.** It issues a new run and leaves the origin run as it was. Every check
  and update of the new run is decided again, an explicit deny still applies, and guardrails are checked
  before the update as before. A guardrail approval is never accepted as a decision here.
- **The application authenticates both sides**, limits how fast an agent can submit beyond the cap on
  undecided requests, and treats the proposed resource ID and fields as untrusted when it shows them.

AI tool guards (`@rolebook/ai`, and `@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai` and
`@rolebook/mcp` over it; [guide](https://rolebook.dev/docs/ai-tools)) check the tool calls of a model:

- **The application authenticates the session.** `createToolSession()` marks facts that the server
  verified. A tool input, a chat message or a framework's tool context is never one. The mark belongs to one
  installed copy of `@rolebook/ai`, so a session from a second copy is refused.
- **An adapter is trusted server code.** The author of an adapter over `@rolebook/ai/adapter`, like the
  application, supplies the session, the complete list of tool names, the call IDs and the input. Rolebook
  cannot detect a wrong one, or a tool that the framework runs without the engine. `createToolEngine()`
  validates the bindings and keeps its own frozen copy, and there is no exported way to skip that.
- **Only `execute()` authorizes.** `Engine.execute()` checks a call with the current session, and is the only
  operation that runs it and that commits or settles an edit. `check()` and `approval()` are advice for the
  framework. `check()` also resolves for an edit that was attempted before, when access is gone, so it must
  never be used as a permission to run a tool or to settle an edit elsewhere.
- **Confirmations come from messages of the Vercel AI SDK only.** A user can write those messages, so a
  confirmation protects the user from the model and not the application from the user. An adapter for another
  framework must not pass messages to the engine.
- **Bindings and handlers load by tenant.** `resource` must look a record up for `session.tenantId`, and a
  tool's own function must do the same when it reads the data. Rolebook does not compare the record that the function
  returns with the one that `resource` checked.
- **Edits need stable IDs and durable storage.** A stored edit belongs to one tenant, run and call ID. Every
  process and every adapter that can retry the call must use the same store. The commit is an agent run, as
  described above. Guardrails and approvals are checked before its transaction, not inside it.
- **The guard redacts results, not everything a tool does.** Logs, events, caches and an `"unrestricted"`
  result are outside it.

What holds for each delegated operation over HTTP (`createDelegatedDispatch()` on
`createSharingHandler()` or `@rolebook/server/core`; the SQL adapters' `delegatedDispatchOptions()`):

- **Actor and tenant.** Every operation runs as the authenticated actor in the authenticated tenant,
  both from the handler's trusted context (`getContext`), never from the body. A server without
  `delegatedDispatch` answers every `sharing.delegated.*` path `404 UNKNOWN_OPERATION`, after
  authentication.
- **Rejected request fields.** The request schemas are closed at every depth, so a body carrying a key
  the operation does not declare, such as `tenantId`, `actor`, `onBehalfOf` or `receivingAudience`, or
  a `mode` or `actor` inside `check`'s `dispatch`, is `400 INVALID_REQUEST` and nothing is dispatched.
  Only `resolveOutcome`'s `intent` is free-form JSON, compared by digest with the sealed attempt.
- **Domain outcomes are HTTP 200.** In `createDelegatedDispatch()`, a failure is reported to
  `onInternalError` and answered as the operation's own `UNAVAILABLE` (`{ status: "unavailable" }` for
  `resolveOutcome`), never as a 500. That holds for the dispatch `createDelegatedDispatch()` returns,
  not for any `delegatedDispatch`: the handler validates whatever a dispatch answers, and an answer
  that is not a valid result for the operation, or a dispatch that throws, is `500 INTERNAL`. The answers distinguish refusal from unavailability, an allowed check can carry a chain
  witness, `listGrants` returns grant summaries and `resolveOutcome` can return a committed receipt.
  There is no blanket non-disclosure guarantee across these operations. Within `narrow` and `revoke`,
  an unknown grant ID and a grant the actor neither issued nor is represented by answer the same
  `REFUSED`; `check` answers an unknown grant ID and a missing resource `REFUSED`.

| Operation | Who may act | Eligibility fenced in the transaction | Audience | Replay and idempotency |
| --- | --- | --- | --- | --- |
| `check` | The actor as the chain's leaf delegate, for the represented subject the stored chain names | The represented subject and every delegate, before the chain rows are locked | `dispatch.audience` and the stored grant's audience must both equal `receivingAudience` | Read-only; the strict check commits a decision event with the answer |
| `issueRoot` | The actor, as issuer and represented subject | The actor and the delegate; the actor again before a keyed replay or conflict is disclosed | The requested `audience` must equal `receivingAudience`; another answers `REFUSED`, and writes no grant or idempotency receipt | `idempotencyKey` per tenant, actor and operation: the same canonical request answers `ALREADY_APPLIED` with the original `grantId`, a different one `CONFLICT` |
| `issueChild` | The parent grant's delegate | The represented subject, the actor and the new delegate, before the parent chain is locked | Inherited from the root; a parent of another audience answers `REFUSED` like an unknown parent, before any grant row is locked | As `issueRoot` |
| `narrow` | The target's issuer or represented subject | None | A target of another audience answers `REFUSED` like an unknown grant, whatever `expectedRevision` is, before any grant row is locked | `expectedRevision` is a compare-and-set; a stale revision answers `CONFLICT` |
| `revoke` | The target's issuer or represented subject | None | As `narrow` | Repeating it answers `APPLIED` again and sweeps any live descendant; the revocation is audited once |
| `listGrants` | Lists grants whose represented subject or issuer is the actor | None | Only grants whose audience equals `receivingAudience` | The cursor binds the tenant, actor, audience and filters |
| `resolveOutcome` | The actor and tenant the attempt handle was sealed for | The actor, before either journal is read | Not applicable; the handle binds the restore-epoch authority, tenant and actor | Answers a stored receipt or void; when both journals are empty and the intent matches, it records a terminal void, after which that attempt can never apply its effect |

`listGrants`, `narrow` and `revoke` skip the eligibility check on this path, as the service does in
process, so a deprovisioned actor can still list, narrow and revoke grants it issued or is represented
by. A host that bars that must check eligibility before dispatching. `@rolebook/better-auth` does so
for every operation it serves: with its opt-in `delegated` option (PostgreSQL on Better Auth's built-in
Kysely database only) it serves six operations, `check`, `issueRoot`, `issueChild`, `narrow`, `revoke`
and `listGrants`, and answers `resolveOutcome` `404 UNKNOWN_OPERATION`, as a server without it does.
It locks the actor's Better Auth `member` row in the operation's own transaction before any grant row
is read, for all six, so a removed member gets `REFUSED` from `listGrants`, `narrow` and `revoke` too,
and a refused `check` commits no decision event. The plugin serves no delegated resource write and
seals or opens no attempt: the application supplies no attempt key, restore-epoch authority
(`createRestoreEpochAuthority()`) or authority epoch, the kit configures inert internal placeholders
for them, and a hierarchy-enrolled tenant, whose protected admission would need a real one, answers
`UNAVAILABLE`. These
operations therefore bind no restore epoch, and the
[restore epoch coordination](POLICY_RECOVERY_RUNBOOK.md#external-restore-epoch-coordination) in the
policy recovery runbook has nothing to advance for them. A removal that commits
first wins; an operation that takes the fence first completes and the removal serializes after it. Its
member-removal cleanup (the default `memberRemoval: "revoke"`) revokes the removed user's grants as
represented subject, issuer or delegate, so once that cleanup has committed a re-add does not revive
them. A re-add that commits before the cleanup takes its lock keeps the grants (the cleanup then
revokes nothing), and a cleanup that fails, or a member row deleted outside Better Auth's hooks,
leaves the grants live. Block rejoining until `removeMemberAccess` succeeds while the user is
absent. After a rejoin, the grants can work again and cleanup reports `MEMBER_ACTIVE`. Review and
revoke any unwanted grants explicitly.

The cleanup identifies the removed member from the removal's response, as Better Auth's after-hook
chain leaves it, so what it reports describes the response visible to Rolebook and cannot establish
whether a removal committed. The application's global `hooks.after` runs before every plugin's
after-hooks; an `APIError` thrown by an earlier after-hook becomes the response the later hooks see
and lets them run, and any other thrown exception stops the chain before the cleanup runs. An
`APIError` response (checked before any other field is read) is treated as a refused removal and not
reported, even when an earlier hook threw it after a committed removal; a later hook can supersede
that error again. Any other response that names no removed member is reported through
`onInternalError` as `Member-removal cleanup skipped because the response did not identify a removed
member.`; that also happens when an earlier hook replaced a refused removal's `APIError` with plain
JSON, when nothing was removed. A replacement that still looks like a member is not reported: the
cleanup runs for the organization and user it names. Revocation is attempted once per direct
resource membership and each attempt is refused for an active member, so a member still in the
organization keeps every membership and each refused attempt is reported as `MEMBER_ACTIVE`; a
member with no direct resource memberships there produces no report on a kit without delegated
operations, while on a kit with delegated operations the delegation cleanup checks the membership
once, with no delegation grants or many, and reports one `MEMBER_ACTIVE` for it. A user
who is not a member has their stored grants in that organization revoked. After-hooks are trusted
code: one that substitutes a member of a different organization, or a different user, makes the
cleanup act on the organization and user it names (current membership protects that user, an
absent user's stored grants in that organization are revoked), and the member actually removed
keeps their grants until the application revokes them. Reading the response never
throws out of the hook; a throwing accessor is reported. Applications with such hooks call
`removeMemberAccess()` themselves with the actual removed organization and user IDs after the
removal commits, ideally before any re-add. Access is not at risk: every operation rechecks
membership, so the removed user has none either way. What a skipped cleanup loses is the revocation
of stored grants (resource memberships, and delegation grants on kits that enable them), which come
back if the same user is re-added, and the `member.revoked` audit events. Routing rewrites by a
plugin during Better Auth's initialization are unsupported: the startup check cannot see them.
Hooks are trusted in the same way for request context: a hook that puts one request's headers or
cookies into another request makes Better Auth, and therefore Rolebook, treat
that request as the other user. Rolebook refuses a session result that belongs to another call, but
it cannot detect replaced headers, so hooks must not cache or share request context between
requests; a hook that must cache keys the entry by the session itself, never by path alone.

Each service therefore creates, narrows and revokes only grants for its own `receivingAudience`
(ROLEBOOK-155). Where several services with different audiences share one tenant's grant store, a
grant is managed through the service it names, and a session at one service cannot issue for, or
withdraw authority at, another. A keyed `issueRoot` or `issueChild` retry whose receipt was committed
before this rule still replays that receipt. `@rolebook/better-auth`'s member-removal cleanup is the
one first-party path that spans audiences: it revokes the removed user's grants of every audience in
the organization, as each grant's issuer, through an internal entry point. No delegated operation
reaches that entry point and no caller chooses the grant it revokes; it runs only once the member row
is gone. A host without that plugin whose own cleanup must revoke grants of several audiences calls
`revoke` on a service configured for each.

This is unrelated to the Sharing delegation ceiling below, which bounds what a manager may hand out.

Applications that need those capabilities must own the corresponding data, transaction, and
integration boundaries outside the evaluator.

The PostgreSQL [local user erasure job](site/sharing-postgres/index.mdx#erase-a-local-users-sharing-data)
is a privileged maintenance operation. The application authorizes permanent deletion and supplies
the complete Sharing catalog. The job locks the disabled account, refuses remaining ownership
and rewrites sharing audit identifiers. The application must prevent reactivation and ID reuse,
stop competing writes for the account and handle its own logs, queues and external copies.

The first-party `@rolebook/sharing` companion packages are one such integration layer. They do not
change this core trust boundary: a sharing adapter must establish tenant-scoped resource provenance,
current identity eligibility, membership, ownership, and ancestry before it creates a Rolebook
binding. Sharing-package decisions remain no stronger than those authoritative inputs.
`createVersionedSharing()` selects the policy version from the customer's policy store. Reads may
use the previous generation for at most the configured refresh interval, or `maxStalenessMs` while
the store is unreachable; writes fence the generation and the tenant's custom-role revision in the
mutation transaction. An idempotency key replays its committed answer only while its record is
kept: after `pruneSettledRecords()` deletes it, a retry of the key runs as a new command,
re-authorized against current state. Pruning keeps idempotency records 30 days unless the call sets
another retention, so operators choose one that outlasts every client's retry window.
`lookupExecution()` reads such a record without executing anything: a committed answer reaches only
the actor whose fingerprint it is, a record of another command is reported only to an actor who can
see the resource, and `not_found` is never proof that a command did not run. `customRoles.set`
writes a tenant's custom roles in one fenced transaction or not at all; like `define` and `remove`,
it records the actor and does not authorize the caller. Custom roles are tenant-local labels bounded by a static template. A role
that is deleted, invalid, or above its template is omitted from evaluation, and a membership that
names it fails closed. See
[the resource-sharing architecture](RESOURCE_SHARING_ARCHITECTURE.md) for the companion module's
additional storage and concurrency invariants.

Teams (`@rolebook/teams`) are flat group principals in the sharing layer. A team can hold resource
memberships and receive subject-bound invitations, but it never acts and never owns a resource: the
`OwnerRef` type rejects a team reference at compile time, the sharing module rejects a team owner
(`GROUP_CANNOT_OWN`), and the memory, PostgreSQL, and SQLite adapters reject one again (`group_owner`). A
member's team-derived access is read from the team directory on every request, so leaving a team
ends it on the next request, while a direct grant is unaffected. Mutations a team role may have
authorized carry a team-membership authorization fact for each team that holds a membership on the
mutated resource (or receives the invitation being accepted), which the PostgreSQL fence locks and
rechecks in the mutation transaction, and every mutation carries one fact with the actor's complete
team set, even an empty one. The fence reads that set again in the transaction; a team joined since
preflight changes it, so the mutation rolls back and is authorized again against the new teams and
any deny they carry. Under `SERIALIZABLE` isolation a join committed before the transaction's
snapshot is seen, and a later one is validly ordered after the mutation. Granting a team requires
the eligibility fence to verify that the team belongs to the tenant. An actor cannot grant, change, or invite a team they currently belong
to (`SELF_PROMOTION`), nor, unless they own the resource, revoke one whose role carries a deny;
revoking an allow-only team membership only reduces their access and is permitted. Only the owner
may give a team a role that carries a deny, and an owner's revocation or role change ignores
membership-derived denies, so a less-trusted manager cannot lock the owner out. A failing team
directory rejects the request rather than dropping a team, because a dropped team could carry a
deny.

A separately configured transactional profile may expand a member's direct teams through parent
teams. Strict PostgreSQL and SQLite pages take the configured teams from that snapshot's directory
even when the rest of the identity is resolved before and after the read. Core and the membership
expiry check use the same teams. Core receives one deduplicated flat principal list of at most 64 groups. The expansion
is optional and fail-closed: a cycle, a depth above 4, a corrupt row, a missing registry endpoint,
or a larger closure is unavailable, not a shorter allow. A different valid lineage conflicts;
duplicate, over-cap, or malformed evidence is unavailable. The profile id is the full
`[schema, prefix]` JSON text. Identifier limits keep a legal PostgreSQL id at most 95 characters
and a legal SQLite id at most 41, both inside the 128-character opaque-id bound. Nested
membership writes do not rely on `SERIALIZABLE` alone for an empty membership set: PostgreSQL
takes `LOCK TABLE ... IN SHARE MODE` on the membership table before the transaction's first read,
so the snapshot includes every team change the lock waited for, and SQLite's `BEGIN IMMEDIATE`
excludes other writers for the transaction. A PostgreSQL transaction that read anything before that
lock is refused (`unsupported_isolation`). A delegated check takes the same lock before its first read, so its answer and its decision event include every team change it waited for. A governance attachment with a group source also locks
the direct table its principal closure reads, right after the membership table, and compares its
tenant, subject, and group IDs as exact text; `listRequests()` never commits and takes neither lock.
If that direct table is a separate projection, the writer must update it and the membership table in
one transaction. The membership table is therefore locked before the
organization member rows: an application transaction that deletes an organization member first and
team memberships after it, or by cascade, can deadlock with a write (`40P01`). It must retry, or
run `LOCK TABLE ... IN ROW EXCLUSIVE MODE` on the membership table before that delete. A deadlock
only rolls one side back; it never decides from the older membership. A custom PostgreSQL directory
without `lockMembership` does not get this guarantee, and the adapter warns once about it. Flat
`withTeams` is unchanged. Clerk, WorkOS, and Better Auth directories are not lineage authorities. This is not
inherited resource sharing and not a general relationship graph.

Sharing grants are made by actors less trusted than the owner, so the sharing module enforces a
delegation ceiling: an actor other than the owner can hand out, change, or take away only access it
holds itself on the resource. Granting, changing, or inviting to a role requires covering every
allow it carries; changing or revoking a member requires covering the member's current role and
every deny the change lifts, since lifting a deny hands out what it blocked. Coverage is a
rule-level test (an unconditional or identical allow, and the actor's own denies carried
identically) plus, for the resource's own type, a current Rolebook decision. An invitation is
rechecked against its creator at first acceptance: a creator who is no longer eligible, may no
longer manage invitations, or no longer covers the invited role makes it `INVITATION_UNAVAILABLE`.

`SharingAdapter.requiredEligibleSubjects` is part of that contract: an adapter must hold the named
subjects' tenant eligibility for the duration of the read or mutation, which closes the window
between the identity preflight and the committed mutation. `@rolebook/sharing-postgres` does this
with a `SERIALIZABLE` transaction and a `FOR SHARE` lock; `@rolebook/sharing-sqlite` holds the
database write lock from `BEGIN IMMEDIATE` to commit, which excludes every other writer to that
file. The in-memory adapter holds no
transaction and takes no locks, so it can only re-check rather than hold, and only when its
`fenceEligibleSubjects` option is configured; unconfigured, it treats every supplied subject as
eligible. It is a fixture for the contract kit, not a production adapter. The reusable contract in
`@rolebook/sharing-testkit` asserts that an adapter acts on the field.

On built-in PostgreSQL and Bun SQLite, `@rolebook/better-auth` single and membership-table
kits require explicit, atomic operator activation after migrations. Pin the returned marker
outside the database on a fresh runtime. Missing or mismatched evidence denies admission,
reads and writes. A backup may replay the same marker. There is no in-place marker rotation.
For restores and moves, keep traffic off, set up a clean deployment offline, invalidate
prior sessions and reconcile grants and revocations before serving traffic.
Keep operator credentials separate from the restricted PostgreSQL runtime.

Suspension blocks owners too. Independent reason holds survive session invalidation failures.
A new hold commits under the tenant barrier even during cleanup or an account freeze.
It advances the hold epoch without removing earlier holds or releasing the blocked binding.
An in-flight readmission cannot publish after that change. An independently verified
operator may suspend a sole user but cannot clear holds or restore access on that authority.

If invalidation fails, keep the subject blocked. Retry the latest suspension with its
original operation ID and unchanged approval while it remains current. If a second hold
has committed, the first operation is stale. Retry the second suspension instead. Its
idempotent invalidation hook must revoke **all** prior sessions for the subject, including
any missed by the first attempt. An `already_applied` response after that retry leaves both
holds in force. If another event has advanced the epoch, complete invalidation independently
before attesting to it. Never attest to success based solely on a committed suspension.

With Better Auth 1.7.29 sessions stored only in the database and no `secondaryStorage`, a
delayed `invalidateSessions` call that deletes all sessions for the subject can sign out a
session created after recovery. That extra sign-out fails closed; it cannot grant access.
Never skip invalidation based on `ctx.epoch`. It is tenant-scoped, retries of a hold share
it, and an interrupting `suspend` can have the same epoch as a `readmit` or `retire`
reservation. Deduplicating on that value can silently skip a required invalidation.

In Better Auth 1.7.29, `internalAdapter.deleteUserSessions` with `secondaryStorage`
configured (including with `storeSessionInDatabase: true`) updates
`revoked-sessions-before-${userId}` with a separate read and write, and a cache miss reads
the database without checking that marker when `storeSessionInDatabase: true` and
`preserveSessionInDatabase` is disabled. Overlapping invalidation calls—including Better
Auth's own password, ban, or revoke-all routes and deferred post-transaction storage
updates—can lower the stored cutoff and make an intervening session usable again unless
every caller is serialized per subject through completion or the store enforces an atomic
monotonic cutoff on every lookup (including database fallbacks).

Any single deletion—whether deleting all rows for the subject or only rows with
`createdAt <= cutoff`—removes only rows committed before it runs, and a
`session.delete.before` hook returning `false` can also silently skip deletion without
throwing. Two in-flight windows in Better Auth 1.7.29 can survive a deletion:

- **Already-stamped sessions awaiting insertion:** Better Auth stamps `createdAt` with the
  application server's JavaScript clock before awaiting `databaseHooks.session.create.before`
  hooks and inserts the row afterward. A persistent, atomically monotonic per-subject cutoff
  (`createdAt <= cutoff`) checked on every session lookup (including database fallbacks),
  captured afresh after the lifecycle change commits or reserves on the same authoritative
  clock that stamps `createdAt`, closes this window in addition to deleting existing rows.
- **In-flight authentication before session creation:** Flows such as email sign-in load the
  account and await password verification before calling `createSession`, so an attempt
  already in progress when invalidation finishes can receive a `createdAt` later than the
  cutoff and pass a creation-time cutoff check alone. To close this window, bind sessions to
  a persistent per-subject generation captured before authentication starts, advance it
  atomically on invalidation, and revalidate it both at session issuance and on every lookup
  (including database fallbacks).

Without lookup-time enforcement covering both windows, block new sign-ins for the subject,
let in-flight authentication and session creation finish, then delete all sessions and verify
again before attesting `sessionsInvalidated: true`.

Before attesting `sessionsInvalidated: true`, independently verify that no usable session
remains. Better Auth 1.7.29's `listSessions` cannot prove completion on its own because
its database query defaults to 100 rows.

Clear each hold independently. If a clearance loses authority, use a new operation ID
and fresh independent approval for that same hold and reason. This appends an audit event,
advances the epoch and leaves other holds unchanged. A different proof alone cannot
replace a live clearance. If the recorded peer is still active at the recorded generation,
the verifier must positively attest `priorClearanceRevoked: true` for that reason. Refuse
ambiguous or unavailable evidence. At recovery, revalidate the latest
clearance for every hold against a verified active peer authorized for its reason, excluding
aliases and direct or transitive authority from the target. Without one, refuse recovery.
Resume requires proven session invalidation, continuous identity and membership and all
holds cleared. Only still-valid grants apply.

A new tenure requires fresh authorization, resolved ownership and retirement of prior grants.
Bind retries to the full state and epoch. If the approver or successor changes during cleanup,
use a new operation ID and fresh approval. The reservation fences earlier attempts before
session invalidation. An unchanged proposal retains its cleanup job. A changed proposal
supersedes the pending job and preserves its history and abandoned identity claims. Recovery
rechecks ownership and session invalidation before publication. A proof change alone
cannot redirect a pending job. A frozen account proposal cannot be redirected while
another tenant has a pending admission or a binding on that proposal. Do not rotate
account identity in place over those bindings.

During a shared account rotation, a suspended tenant still participates in the final
identity check. Suppose tenant T1 has published account `u2` and suspended the member.
If T1's source membership temporarily becomes ineligible before T2 finishes, T2's
publication rolls back with `conflict`. Its job stays pending at revision 1, with no
completed readmission event. The account stays frozen and both tenants deny access.

Once T1 is eligible again with the exact published membership tenure and account `u2`,
retry T2's original operation with its approval reverified. A different approver requires
fresh approval and a new operation ID. Successful publication activates `u2` and T2's
binding. T1 remains suspended with its holds intact.

For permanent departure in either mode, call `retire` only with independent evidence
that the exact old membership ended. Missing or ineligible source rows never authorize
retirement by themselves. An authenticated, active independent peer must attest
`permanentDeparture: true` and `ownershipResolved: true`. Without that peer, leave
access blocked. Invalidate prior sessions and independently prove `sessionsInvalidated`
before cleanup. Rolebook rejects live memberships. A remaining ineligible
membership row must match the ended tenure or a successor tenure recorded by this binding's
pending or superseded job for the same generation. A remaining account must match the ended
account, the frozen proposal or a successor account recorded by such a job. If both values
need job evidence, one job must match both. Never edit source rows to force retirement.

The peer attests that both the binding and any unpublished successor for that generation
have ended. The retirement context reports `oldM` and `nextM: null`. Retire an abandoned
rejoin on an active account before rotating the account again. If it has already rotated,
restore the recorded account through authoritative recovery before retiring.

Retry `progress` with the same operation until `retired` while the source stays unchanged.
If a sibling redirects the frozen account during cleanup, obtain fresh approval and use
a new operation ID for the changed source. Retirement removes old grants
and preserves holds. Clearing a hold on a retired binding leaves it retired. Rejoining
requires a separately authorized `readmit` with a fresh tenure or account and all current
clearances verified. Ordinary reconciliation cannot publish over a hold, including one
added during cleanup. Once a permanently departed sibling is retired, retry the pending
tenant's publication under its own reverified authority. Activation still requires a
consistent account across all remaining bindings.

If a user permanently departs during a pending rejoin, `retire()` supersedes the
rejoin and restores the original retired binding without a second retirement history
row. Holds and abandoned tenure and account claims remain in place. Any unbound source
membership row for the subject blocks freeze settlement with `conflict`, including an
ineligible row that enrollment skipped (for which `admitFirst` returns `not_found`).
Resolve it through the application's normal membership flow—either remove the row or
make it eligible and call `admitFirst`—then retry the same operation with unchanged live
approval.

If the final retirement leaves no active or suspended binding during a freeze, Rolebook
clears the proposal. It keeps the previous account current only if every retired binding
still matches it. If any binding published a different account, even before a redirect,
Rolebook also clears the current account
(`current_u = NULL`). Neither `readmit` nor `admitFirst` can reuse the previous or proposed
incarnation in that case. First admission stays blocked until an authorized `readmit`
establishes a fresh account proposal on the frozen head. If an eligible unbound tenant
prevents that `readmit` from finishing, it returns `conflict` with its job pending; call
`admitFirst` for that tenant on the proposed incarnation (the new binding stays inactive
until settlement), then retry the original `readmit` with the same operation ID and
unchanged live approval.

Retirement order matters. If the last remaining member has published the proposal when the
others retire, it can become current before that member retires. If that member retires first
and the others retire on the old account, both values clear. Both orders prevent reuse of
abandoned accounts. An unpublished proposal remains claimed even when the previous account
stays current.

Retry a lost retirement response with the same operation, approval and source tuple.
A new tenant on the proposed account must be admitted separately before the final
retirement can publish that account for the surviving tenant.
See [application tenancy](site/better-auth.mdx#single-and-membership-table-tenancy).

In organization mode, `@rolebook/better-auth` relies on that fence for Better Auth's `member` and `user` rows, so its
Sharing kit must reach the database Better Auth writes to. On Better Auth's built-in Kysely database
the kit and Better Auth share one `pg` pool: `rolebook(kit)` requires Better Auth's `database` to be
the kit's `storage.pool`. A kit that serves delegated operations also requires its
`storage.executor` to be the executor `createPgExecutor()` built over that very pool, which
`@rolebook/sharing-postgres` records privately when it builds one (a `WeakMap` from executor to pool,
read through the internal `@rolebook/sharing-postgres/internal/executor-identity` entry); a genuine
executor of another pool is refused while the kit is built, so membership fences and grant writes
cannot run on another database than the one Better Auth authenticates against. On Drizzle over PostgreSQL
(`@rolebook/better-auth/drizzle`) they do not: Better Auth writes through the application's Drizzle
`db`, Rolebook through its own `pg` pool, and neither shares a transaction with the other.
`createDrizzleBetterAuthSharing()` accepts only a binding `createDrizzlePostgresAuthBinding()`
registered (a private `WeakMap`, so a copy or a hand-made object is refused), reads `storage.pool`
once, and, when the kit is built and again on that same pool before migration DDL, proves rather than
assumes the shared database. A pool transaction and a `db` transaction each read the database name,
OID, server start time (as epoch) and `pg_is_in_recovery()`, and each sees the other's
transaction-scoped advisory lock on a random key held by the other's backend. A standby on either
side is refused: advisory locks work on a hot standby, so the recovery check is the guard there.
Each proof transaction's first statement, before any lock, bounds it on the server: any later
statement or lock wait longer than the time left until the proof's deadline is cancelled
(`statement_timeout`, `lock_timeout`), and the session ends if the transaction idles for that time
plus 4 seconds. Past the deadline the proof rolls back (or destroys) its own pool connection and
waits up to 2 seconds for its `db` transaction to end, then refuses; a `db` transaction whose
connection does not answer can stay open until the server's bounds end it, holding at most a
transaction-scoped advisory lock on a random key. The kit then checks, against
the live catalog, that the `user` and `member` tables the Drizzle schema names (with Drizzle's
column casing, and without `customType` value mappers on the columns Rolebook reads) exist as
tables with accepted base column types and an `id` unique on its own, that
`db` resolves the same relations, and that the pool role can read them and take the fence's row
locks and member removal's table lock (`IDENTITY_SCHEMA_MISMATCH`). No relation the Rolebook
migrations create by name may share a name with a relation the Drizzle schema declares, and no
table they create may share a name with an enum type there (`MODEL_NAME_COLLISION`); relations
outside the Drizzle schema are not inspected at construction.
The binding snapshots the schema's entries once for both Rolebook and Better Auth's adapter, and
gives each Better Auth instance its own adapter. Better Auth's native joins
(`advanced.database.joins`), which read through the schema given to `drizzle()` (`db.query`), are
refused at `rolebook(kit)` init, so Better Auth reads and deletes sessions through the binding's
schema only; the binding also refuses a `drizzle()` schema (or Drizzle 1.0 relations) holding another user or member table
under Better Auth's keys. At init every model Better Auth addresses through the binding (session,
account, organization, invitation, plugins' models) must be a base `pgTable()` under Better Auth's
resolved model name: an alias, view or subquery would let Better Auth select through one relation and
delete through another, so a deleted session could stay readable (`IDENTITY_SCHEMA_MISMATCH`). On Drizzle 1.0 it also refuses a codec that converts a column Rolebook reads, and a database that does not show its column naming, codecs or relations. It refuses a Drizzle database with a query cache, which could answer Better Auth's
session reads after a revocation, a transaction handle, any driver other than node-postgres, and a
node-postgres database over a single `pg.Client`, on which Drizzle runs every transaction on the one
connection so that a concurrent request's write could be rolled back with another's transaction. `rolebook(kit)` accepts only the binding's own adapter object and
Better Auth model names that match the binding's. These checks are point-in-time: the application
must keep `db` and the pool pointed at the same primary for the life of the process, with fixed
routing (no replica routing, no connection-string or pooler-target changes), keep the pool role's
privileges, and keep Rolebook's tables out of its Drizzle migrations (`drizzle-kit push` would
otherwise drop them). `tablesFilter: ["!*rolebook*"]` covers every Rolebook table except those under a
custom prefix that does not contain `rolebook`, each of which needs its own `"!<prefix>_*"`:
`storage.policyStore.tablePrefix`, and each resource descriptor's `governance.tablePrefix`,
`delegation.tablePrefix` and `hierarchyControl.prefix`. The complete table inventory is the
`CREATE TABLE` statements in `kit.migrations.steps` and the table entries in `step.relations`
(governance steps create their tables in code, so their `step.sql` and `kit.migrations.compile()` hold
only a comment). `drizzle-kit` 1.0 `push` also plans `DROP SCHEMA "<schema>";`, without `CASCADE`, for
an undeclared schema: PostgreSQL refuses it while excluded tables remain and drops the schema if it is
empty, so `schemaFilter` must name only the schemas the application manages, for example `["public"]`.
Drizzle over SQLite or MySQL, replica-routing handles, an application-built
`drizzleAdapter()` or `prismaAdapter()`, and other adapters are refused for Sharing
(`ADAPTER_UNSUPPORTED`), as are Better Auth teams on the Drizzle and Prisma bindings
(`INVALID_OPTIONS`).

On Prisma ORM 7 over PostgreSQL (`@rolebook/better-auth/prisma`) the same model holds with the
application's `PrismaClient` in the place of `db`: `createPrismaBetterAuthSharing()` accepts only a
binding `createPrismaPostgresAuthBinding()` registered (the same private registry; a Drizzle binding
is refused, and the Kysely factories refuse both), and runs the same identity, advisory-lock, catalog,
privilege and collision checks at construction and before DDL, the Prisma side through
`$queryRawUnsafe` on the client and inside interactive `$transaction`s. Rolebook takes the physical
user and member tables and columns from the client's generated data model (`@@map`, `@map`,
`@@schema`, else the `PrismaPg` `schema` option, else `public`; Prisma schema-qualifies every table
and ignores `search_path`). Because that data model is read from the client rather than from the
queries Prisma compiles, the kit also proves it through the client's own model queries, independently
of the rows: in a read-only Prisma transaction, each model's `findFirst` must lock exactly the table
Rolebook checked, and for each field Rolebook reads, the SQL Prisma compiled for a `findFirst`
selecting it (read from `pg_stat_activity` through the pool, or through the same client when the
pool's role may not see it; a possibly truncated statement or one of an unrecognized shape is
refused) must name exactly the mapped
schema-qualified table, `id` column and column. The collision check is schema-qualified and covers
every model's table (`@@ignore` models included), view and enum type (an enum only against
Rolebook's tables), every implicit many-to-many table (a relation with lists on both sides, `@@ignore`
models included, in the schema and under the 63-byte names Prisma 7.10 gives it) and its indexes, every `map:` name, and every index, key and sequence name Prisma derives from
a table and its columns (cut to 63 bytes as Prisma does), against every relation Rolebook's
migrations create by name, governance's included. The binding refuses anything that could make
Better Auth read something other than what Rolebook checks: another provider, a driver adapter other
than `@prisma/adapter-pg`, Prisma Accelerate (which may answer from a cache and whose database cannot
be proven), any `$extends` extension (query and result extensions can rewrite reads; read replicas
are an extension), an interactive-transaction client, a global `omit` of a user or member field, a
`userDefinedTypeParser`, and a field of another Prisma type. Better Auth's native joins
(`advanced.database.joins`) are refused at init on Prisma: its 7.10 data model does not record which
fields a relation joins on, so the user a session join returns cannot be verified. On every arm a
session whose `userId` differs from the id of the user returned with it is unauthenticated. Only
`@prisma/client` `>=7.10.1 <7.11.0` is accepted, and a missing or reshaped private field the binding
reads is refused rather than read as unset.

The application process is trusted for the objects it passes. The client's version, tag and private
fields, and the adapter's name, are structural checks that guard against misconfiguration and
releases of another layout, not against application code that builds a lookalike: a Prisma client is
a proxy over plain objects with no checkable provenance. The one provenance check is the driver
adapter: at kit construction it must be an instance of `PrismaPg` from the `@prisma/adapter-pg`
(`>=7.10.1 <7.11.0`) that `@rolebook/better-auth/prisma` resolves, in its ES module or CommonJS build. An application that hands Rolebook
a forged client or pool can make it read other data than Better Auth; that is outside this model,
like any other code running in the application process. `@prisma/adapter-pg` runs each transaction on its own pool connection and other statements
through the pool, so a write outside a transaction cannot join one. These checks are point-in-time
too: the application must not change `PrismaPg`'s options or regenerate the client against another
database without rebuilding the kit, and must keep Rolebook's tables out of Prisma Migrate (in their
own PostgreSQL schema, which `prisma migrate` and `db push` otherwise plan to drop) and each resource
table's revision column in its Prisma model.

Access-change webhooks (`@rolebook/server/webhooks`) treat the endpoint URL as operator
configuration. The sender requires `https:` (or loopback `http:`), refuses credentials and
fragments, and never follows redirects, but it does not block private, link-local or loopback
addresses, names that resolve to them, or DNS rebinding. A deployment that lets tenants choose
endpoint URLs must route delivery through an egress control that enforces which addresses may be
reached.

## PostgreSQL tenant row-level security

Rolebook never generates, synthesizes or applies PostgreSQL row-level security (RLS) policies, and
never translates Rolebook policy rules into SQL policies. Core remains the only authorization
evaluator. An application may still protect its own resource tables with a tenant-only RLS policy
as a second, coarser fence. `createPgExecutor(pool, { tenantRlsContext })` supports that:

- Options are captured once from own data properties of plain objects. The `setting` must be an
  application-owned `<namespace>.<name>` matching `/^[a-z][a-z0-9_]{0,30}\.[a-z][a-z0-9_]{0,30}$/`;
  the `pg`, `rolebook` and `plpgsql` namespaces are refused. Invalid options throw `TypeError`.
- Every executor-opened transaction runs `SET LOCAL` on that setting after its isolation check and
  before any caller SQL; read pages do so after their read-only check. `undefined` from
  `getTenantId()` sets the empty string, a deny sentinel that overrides any session-level or role
  default left on a pooled connection. A tenant value must be a well-formed string of 1 to 128
  UTF-16 code units without control characters; any other value, or a throwing `getTenantId()`,
  rolls the transaction back and discards the connection. The value is escaped into an `E''`
  literal. Standalone `executor.query()` never issues `SET`.
- `getTenantId()` must return the authenticated tenant from trusted request context. Rolebook does
  not check that it matches the tenant a Sharing call names; the policy is the fence for that.

The recommended policy runs the application as a `NOSUPERUSER NOBYPASSRLS` role, enables and
forces RLS on each application resource table, adds no other permissive policy, and compares
`tenant_id COLLATE "C"` (text) or `tenant_id` (uuid) with
`NULLIF(current_setting('<setting>', true), '')` (cast to `uuid` for uuid columns) in both
`USING` and `WITH CHECK`.

Operator obligations and boundaries:

- Every Rolebook-owned table (Sharing live and retained tables, the policy store, hierarchy
  control, the protected-write journal, governance and delegation tables) and every local identity
  projection or directory table must stay free of RLS. The protected-write journal, governance and
  delegation tables, the hierarchy bootstrap source, and fresh managed deletes and moves refuse RLS
  in SQL; the others are not checked on every read or write.
- Better Auth's `user` and `member` tables, the authoritative identity tables Sharing fences on,
  must stay free of RLS: Rolebook's pool and Better Auth's ORM could otherwise see different rows.
  The Drizzle and Prisma kits refuse RLS enabled or forced on them at construction and before
  migration DDL, whichever roles would bypass it (`IDENTITY_SCHEMA_MISMATCH`); on Better Auth's
  built-in Kysely database both use the same pool and role, and the kit does not check.
- Supported with a matching tenant: adapter initialization, reads, mutations, lifecycle work in a
  registered transaction (moves only between the same canonical tenant), strict listing pages,
  authorized named queries, managed updates and protected update callbacks.
- Strict PostgreSQL listings and the authorized key reader require a canonical UUID tenant key
  when the tenant column is a UUID. An equivalent spelling in the database setting cannot
  change which tenant Rolebook uses for identity, policy, routing or cursor verification.
  Named queries still require text keys.
- Only `initializeResourceInTransaction` accepts a caller-opened transaction branded with
  `asSerializablePostgresTransaction()`. The caller must open it at `SERIALIZABLE` and issue the
  matching `SET LOCAL` on that same transaction first. `resourceDeletedInTransaction` and
  `resourceMovedInTransaction` throw `TypeError` on an unregistered transaction before any SQL.
- `listCandidates` is advisory: it can return IDs from RLS-free owner and member tables that the
  application table hides. The Sharing facade hydrates each candidate and runs the Core `check()`
  before disclosing anything; direct callers must do the same.
- `readInvitation`, `listPendingInvitations` and `listAuditEvents` read RLS-free Rolebook tables
  scoped by the explicit tenant parameter. The facade methods built on them need the visible
  application row: `acceptInvitation` checks the token digest, the recipient identity and, on first
  acceptance, the creator's current authority; `describeAccess` requires `management.inspect` and
  includes pending invitations only with `management.invitations`; `auditHistory` requires
  `management.inspect`.
- Replays answer from stored records, not from the visible row or a fresh permission check.
  Mutation idempotency matches `(tenant_id, resource_id, idempotency_key)` and the fingerprint;
  under `createVersionedSharing` a same-actor, same-command flat retry returns `ALREADY_APPLIED`
  before re-authorization even under a missing or different tenant context, while a different
  command under the key, a fresh key, or a plain `createSharing` instance fails closed. A
  hierarchy-enrolled mutation can check the target row before the idempotency record, so do not
  rely on its replay under a mismatched context. A protected receipt matches `(environment_id, scope_id,
  actor_type, actor_id, idempotency_key)` and then the operation and intent or payload digest; a
  stored receipt replays before fresh resource authorization under any tenant context, and a
  different intent throws `IdempotencyConflictError`. Lifecycle replay is adapter-level: it matches
  `(tenant_id, resource_id, operation, idempotency_key)` and the fingerprint, then a stored
  `expected_sharing_revision` answers `already_applied` or `conflict` before the application row is
  read.
- A legacy lifecycle record without a stored sharing revision replays as applied only while the
  application row is absent, and RLS can hide a live row. Replay such records with the matching
  tenant context.
- Refused or unsupported with RLS on the application table: fresh managed deletes, fresh managed
  moves (target or flat parent), fresh moves between different canonical tenants (they fail closed
  and roll back), and bootstrap integrity checks.
- Migrations and the protected-write delivery worker run across tenants and must use a separate
  executor without `tenantRlsContext`.

## Limits

The core uses hard bounds to keep policy compilation and runtime evaluation finite. Current
limits are:

| Input | Limit |
| --- | ---: |
| Policy roles and resource definitions | 128 each |
| Actions per resource | 128 |
| Direct rules per role / total direct rules | 256 / 4,096 |
| Effective rules per role / total compiled rule weight | 4,096 / 16,384 |
| Assignments in one binding | 256 |
| Group principals in one binding (`MAX_PRINCIPALS`) | 64 |
| Resource ancestry entries | 16 |
| Condition-expression nodes / depth | 256 / 16 |
| Field patterns per rule / path segments | 64 / 16 |
| Runtime snapshot: nodes / array entries / object keys | 1,024 / 128 / 64 |
| Assignment snapshot: nodes / array entries / object keys | 4,096 / 256 / 64 |
| Policy envelope snapshot: nodes / array entries / object keys / depth | 32,768 / 4,096 / 129 / 54 |
| Opaque subject and resource ID length | 1–128 characters |
| Concrete request permission length | 257 characters |
| Runtime, assignment, and literal snapshot depth / string length | 16 / 512 characters |
| Explanation trace entries | 64; `traceTruncated` reports omitted evaluated rules |
| Custom roles per tenant / records including tombstones / operator rules | 32 / 256 / 64 |
| Impact preview: pairs / subjects / candidates per subject | 200 / 20 / 50 |
| Policy document | 1 MiB |
| Policy refresh interval | 100–60,000 ms |
| Policy read staleness | ≤ 300,000 ms |

Inputs beyond these limits deny safely at binding or checking time, except invalid policy data,
which fails compilation. Boundary and adversarial tests for these limits live in
`tests/v4-limits-and-closure.test.ts`.

Malformed non-string or oversized request permissions are represented by an empty `permission`
in the denial decision, so decisions cannot reflect unbounded caller input into logs or responses.
