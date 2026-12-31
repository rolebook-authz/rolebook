# @rolebook/guardrails

Access guardrails for [Rolebook](../../README.md): organization-wide policies that run after a
role decision and can **block** it, **hold it for human approval**, or **allow it and notify**.
Each policy can be **enforced**, run in **monitor** mode (evaluated and reported, never changing a
decision), or kept as a **draft** you only simulate. Recorded checks let you preview a policy's
impact on real traffic before you enforce it.

Guardrails only ever tighten. A request core Rolebook denies stays denied with its original code;
an allowed request can become `BLOCKED` or `APPROVAL_REQUIRED`. There is no way to grant access a
role does not give.

The package has no database, network or framework dependency. It ships in-memory stores for the
approval queue and the decision log; production deployments implement the two small store
interfaces against their own database.

## Define policies

```ts
import { createGuardrails } from "@rolebook/guardrails";

const guardrails = createGuardrails({
	format: "rolebook.guardrails/1",
	policies: [
		{
			id: "prod-deploys",
			name: "Production deploys need approval",
			status: "enforced",
			when: [
				{ field: "principal", operator: "isAnyOf", values: ["team:platform"] },
				{ field: "permission", operator: "matches", values: ["service:deploy", "environment:*"] },
				{ field: "scope.environment", operator: "isAnyOf", values: ["production"] },
			],
			effect: {
				type: "requireApproval",
				approvers: [{ type: "team", id: "security-oncall" }, { type: "team", id: "platform-leads" }],
				requestTtlSeconds: 900, // a request waits 15 minutes for an answer
				grantTtlSeconds: 900, // an approval lets the subject repeat it for 15 minutes
			},
			except: [
				{
					id: "sev1",
					label: "During a SEV1 incident",
					enabled: true,
					when: [{ field: "context.incident", operator: "isAnyOf", values: ["sev1"] }],
					notify: "#incidents",
				},
			],
		},
	],
});
```

`createGuardrails()` validates the document (`defineGuardrails()` does so without compiling) and
throws `GuardrailsError` with code `INVALID_GUARDRAILS` and the path of the first problem.

### Fields

| Field | Reads |
| --- | --- |
| `permission`, `action` | The requested permission (`service:deploy`) and the part after the colon (`deploy`). |
| `resource.type`, `resource.id`, `resource.attributes.<name>` | The checked resource. |
| `scope.<type>` | The ID of the resource itself or of its ancestor of that type. `scope.environment` matches a check on the environment or anything inside it. `<type>` uses core's type-name grammar, so `scope.app.environment` is valid. |
| `subject.type`, `subject.id`, `subject.attributes.<name>` | The caller. |
| `principal` | The caller's group principals (teams), as `type:id`. |
| `context.<name>` | The bound request context. |

### Operators

`isAnyOf` and `isNoneOf` compare exact values. `matches` and `notMatches` compare strings with
`*` as a wildcard, in linear time. `lessThan` and `greaterThan` compare one number. `exists` and
`notExists` test presence. A multi-valued field (`principal`, an array attribute) matches `isAnyOf`
and `matches` when any value does, and `isNoneOf` and `notMatches` when none does.

### Unknown facts fail closed

All of a policy's `when` conditions must hold. A condition whose answer is **unknown** counts as
holding for the policy, so a gap in your request facts applies the guardrail rather than skipping
it, and the match is reported with `uncertain: true`. Exceptions are the opposite: they loosen, so
they apply only when every one of their conditions is known to hold. A comparison is unknown when:

- the attribute or context key is absent (`rows greaterThan 500` with no `rows`);
- the value is present but not comparable: an object, `null`, or an array holding one;
- the value has a type no listed value has (`isAnyOf [1]` against `"1"`, `matches` against a
  number);
- the whole fact is unavailable: a binding or `decide()` call without `principals` or
  `context`, or a replayed record that does not hold that bag.

`exists` and `notExists` answer presence, which is known for any key of a supplied bag: an empty
array, `null` or an object is present. So `rows exists` is **false** when `rows` is absent, and a
policy `rows exists AND rows > 500` skips such a request where `rows > 500` alone would apply.
Only an unavailable bag makes `exists` unknown. `principal exists` holds when the caller has at
least one principal.

`scope.<type>` is always known. Core requires a resource's ancestry to reach the root in the
policy's type order, so a resource with no ancestor of that type is outside every such scope:
`scope.environment isAnyOf ["production"]` is false for an organization-level check, not
uncertain. A `principal` condition narrows a policy to members of those teams: the example policy
does not apply to a deployer outside `team:platform`.

### Precedence

When several enforced policies apply, `block` wins over `requireApproval`, which wins over
`notify`. An applied exception turns that one policy into an allow. Every applied policy is listed
in `decision.enforced`, and monitor-mode policies in `decision.monitored`.

## Check requests

Wrap a core authorizer:

```ts
import { createAuthorizer } from "@rolebook/core";
import { createGuardedAuthorizer } from "@rolebook/guardrails";

const guarded = createGuardedAuthorizer(createAuthorizer(policy), () => activeGuardrails, {
	tenantId: "acme",
	onDecision: (event) => decisionLog.append(recordFrom(event, { id: crypto.randomUUID() })),
});

const decision = guarded
	.bind({ subject, principals, assignments, context: { incident: currentIncident } })
	.check({ permission: "service:deploy", resource }, { grants: await approvals.grantsFor(subject) });

if (decision.code === "APPROVAL_REQUIRED") {
	const requests = await approvals.request({ decision, reason });
	return pending(requests); // nothing runs until someone approves and the caller retries
}
if (!decision.allowed) throw new Forbidden(decision.reason); // BLOCKED, GUARDRAIL_ERROR or a core denial
await deploy(); // ALLOWED or APPROVED; decision.notify lists who to tell
```

The wrapper captures the binding and each request once, as deep frozen copies with exactly the
shape you passed, and gives that copy to core, to the guardrails and to `onDecision`, so a later
change to your objects cannot make them disagree. Input it cannot copy faithfully (an unknown
key, an accessor, an array with extra or non-enumerable entries, an explicit `undefined`) is
handed to core unchanged instead of being cleaned up, and if core still allows it the check is
denied with `GUARDRAIL_ERROR`: wrapping never allows what core alone would refuse.

A binding without `principals` or `context` leaves those facts **unknown** to the guardrails,
exactly as in `decide()`, although core checks it with none. Bind `principals: []` and
`context: {}` when the caller truly has none. A core denial comes back with core's own code even
when the guardrails or the clock fail. A core `bind()` or `check()` that throws, failing
guardrails, or a clock that fails on an allowed check deny it with `GUARDRAIL_ERROR`.

An array (`principals`, ancestors, an attribute) must follow core's own rules: a `length` that is
a non-negative safe integer, read once and checked against its bound before any entry, and exactly
its indices, each an enumerable data property.

Keep the core authorizer's types: a permission or role the policy does not declare is a type
error on the guarded authorizer too. Passing a function lets a running process swap the active
set (for example after a console publishes a new version) without rebuilding the authorizer.
`onDecision` and `clock` are read once, when the authorizer is built, each inside its own guard:
an unreadable `onDecision` is no recorder, and an unreadable or non-function `clock` (including
`null`) fails every allowed check closed; only an absent `clock` means the host's. The clock is read once per check, as epoch milliseconds, so a `Date` changed afterwards
cannot affect evaluation or the record. A core denial is recorded at the host's time when the clock
fails. `onDecision` may return a promise, and a rejection is ignored like a throw.

Or call `guardrails.decide()` directly with a core decision you already have. The checked
permission is the core decision's own. Pass the same `principals`, `field` and `context` the core
check was bound with; an omitted `principals` or `context` is unknown, not empty. `decide()` never
throws: a fault, an unreadable input, an unknown input key, an invalid `now`, or a decision whose
`allowed` and `code` disagree returns `GUARDRAIL_ERROR`, a denial.

## Approvals

```ts
import { createApprovals, createMemoryApprovalStore } from "@rolebook/guardrails";

const approvals = createApprovals({
	store,
	guardrails: () => activeGuardrails,
	tenant: session.organizationId, // required, from your trusted session
});
await approvals.approve({ requestId, actor: { subject: carol, principals: carolsTeams } });
```

- `request({ decision })` takes everything from the guarded decision: the subject, permission,
  field, resource and its ancestry. Pass the decision straight from your server-side check, never
  one a client sent.
- Every missing approval is checked against the active guardrails before anything is written. A
  decision made under other approval terms (another revision, other approvers or TTLs) fails with
  `APPROVAL_STALE`; check again. The approvers and TTLs always come from the active policy, not
  from the decision.
- One live pending request exists per tenant, operation and terms. Retries, even concurrent ones,
  get the same request.
- `requestMatching({ decision, reason })` opens all missing requests together. If any pending
  request has a different reason, it returns `undefined` and leaves the queue unchanged.
  This method is available when the store implements `openMany()`.
- `approve()` and `reject()` need the active policy to still have the request's terms
  (`APPROVAL_STALE`), and an actor whose subject or one of whose principals is among that active
  policy's approvers. A requester can never answer their own request (`SELF_APPROVAL`). So an
  approver removed by an edit can neither grant nor reject; a stale request waits to expire, and
  its requester may cancel it. The actor is copied once, before the store's lock wait, so the
  identity authorized is the identity recorded in `resolution.by`.
- Every read and change is judged by the store's clock (`store.now()`), never the host's: a
  pending request whose `expiresAt` is not after it (or is unreadable) reads as `expired`, and
  requests are created and answered at the time the store reads under its lock, so neither a lock
  wait nor a slow host clock can approve one late, and `get()` agrees with the `approve()` that
  follows it. If a policy is edited while a request is being opened, the open is refused under the
  lock (`APPROVAL_STALE`), on the create and the reuse path alike, rather than returning a request
  nobody can answer. `list()` and `grantsFor()` copy their query and subject before waiting on the
  store.
- An approval is a **grant** for that exact operation, ancestry included. It lasts the active
  policy's `grantTtlSeconds` and may be repeated until then; it is not consumed. `grantsFor()`
  returns the ones live at the store's time, newest first and at most 500, each stamped with that
  store instant as `readAt`. `grantsFor()` also notes, in this process only, a reading of the
  monotonic clock for each grant object it returns. `check()` estimates the store's current time
  as `readAt` plus the monotonic time since, and treats a grant as live only while `expiresAt` is
  after both that estimate and its own clock. A host clock behind the store can therefore never
  extend a grant, even one loaded long ago, and one ahead only ends it early. A grant without that
  note (copied, serialized, rebuilt, or passed between processes) is **never** live: call
  `grantsFor()` in the process that runs the check, and pass its grant objects as they are. The
  monotonic reading is taken before the store's time is sampled, so the elapsed time covers the
  whole lookup and the estimate can only run ahead of the store. Two copies of this package in one
  process share the notes (through a registered symbol), so either recognizes the other's grants. An edit to the policy does not revoke grants already given; they
  expire on their own.
- Grants are server-side authority: `check()` trusts the records you pass, so load them from your
  store with `grantsFor()`, never from a client. A malformed grant record (a ref that breaks core's
  rules, a missing or non-string field, an unknown key) is ignored on its own, without hiding valid
  ones beside it. All grants of one check share one copying budget; a list that exhausts it, even
  in its last row, fails the check with `GUARDRAIL_ERROR`.

**Tenants.** `tenant` is required and comes from your trusted session. Requests, lookups, answers,
lists and grants of one tenant never see another's, even in a shared store and even when resource
IDs repeat; ancestry alone does not separate queues. A deployment with a single tenant passes one
constant, such as `"default"`. Load the actor's `principals` from the same tenant as the queue: a
same-named team elsewhere is not the approver.

An `ApprovalStore` makes each method atomic and supplies the time, so every node judges deadlines
by one clock:

- `now()` returns the store's current time, which reads (`get`, `list`, `grantsFor`) use.
- `open(key, create, isLive)` gets or creates the open request for `key` under a lock on the key:
  it returns a pending row with that key for which `isLive(row, now)` holds, or calls
  `create(now)`, marks the other pending rows `expired`, and inserts the result. A failed insert
  writes nothing.
- `openMany(requests)` applies `open` to distinct keys in one atomic operation. It uses one time
  after locking all keys and returns the rows in input order. If a callback or insert fails,
  roll back all changes and propagate the original error. All three built-in stores support it.
- `update(id, change)` calls `change(row, now)` under a lock on the row and writes the result; a
  throw writes nothing.
- `list(query)` keeps only `query.tenant`, judges `status` at `query.at` (a pending row past its
  deadline is `expired`) and keeps only approved rows whose grant is live at `query.grantLiveAt`,
  before applying `limit`.

`createMemoryApprovalStore({ clock })` is for tests, demos and single-process deployments. The
durable stores are `createPostgresApprovalStore` in `@rolebook/sharing-postgres/guardrails` and
`createSqliteApprovalStore` in `@rolebook/sharing-sqlite/guardrails`; those entries are separate
from the adapters' roots, so an application without `@rolebook/guardrails` never resolves it.

## Impact previews

Record checks with `recordFrom()` into any `DecisionLog` (the bundled `createMemoryDecisionLog()`
is a bounded ring buffer that copies each record and reads oldest first by time), then replay a
draft against a window:

```ts
import { simulateGuardrail } from "@rolebook/guardrails";

const since = new Date(Date.now() - 7 * 86_400_000);
const until = new Date();
const records = await decisionLog.read({ tenantId: "acme", since, until, limit: 50_000 });
const impact = simulateGuardrail(draftPolicy, records, {
	since,
	until,
	truncated: records.length === 50_000,
	history: await approvals.list({ policyId: draftPolicy.id }),
});
// impact.matched, impact.byEffect.requireApproval, impact.byEffect.block, impact.samples,
// impact.matchesPerDay, impact.medianApprovalWaitSeconds
```

The simulation treats the policy as enforced whatever its status, counts only checks core Rolebook
allowed (the only ones a guardrail can change), and writes nothing.

Decision records omit subject attributes, resource attributes, and context by default. To retain a bag for replay, pass its flag to `recordFrom()`, for example `keep: { resourceAttributes: true }`. Both `keep` and the flag must be own data properties. Inherited values and getters cannot enable retention.

Each log read requires the trusted tenant ID. Before importing older records, assign each record its verified tenant. The record lists omitted bags in `dropped`, including `principals` and `context` when absent from the binding. Conditions on omitted facts replay as unknown and their matches as `uncertain`. `matchesPerDay` divides by the actual window length.

## Limits

At most 256 policies, 16 conditions per policy or exception, 64 values per condition, 8 exceptions
and 32 approvers per policy. TTLs are whole seconds from 60 to 30 days. See `GUARDRAIL_LIMITS`.

`guardrailsDigest()` returns a `sha256:` content address over the canonical JSON of a validated
set, so two processes can confirm they run the same version. Key order does not matter and an empty
`except` list equals none; the order of array entries does.

Validation reads each property once from its descriptor and refuses accessors, sparse arrays and
non-plain objects, so what was validated is exactly what runs.

The package imports `node:crypto`, so it is not offered for a browser bundle. Its own tests run on
Bun; there is no packed-tarball Node fixture yet.
