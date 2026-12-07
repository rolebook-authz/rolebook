# ROLEBOOK-66 document move and operator-history profile v3

Frozen before implementation against exact baseline
pre-publication baseline `c25bd402fd7743d90b11c851960b075aba4768b1`. Profile ID:
`sharing-document-v3`. Release status: unpublished.

Admission requires every unchanged v1 and v2 oracle expectation, plus the cases
below. Existing v1/v2 CLI entry points and report identities remain reproducible;
v3 uses a new entry point and nests prior evidence rather than relabeling it.
One shared corpus, collector and oracle run against real PostgreSQL, file-backed
Bun SQLite and file-backed libSQL. No production implementation is modified.

## Frozen move corpus

Eight cases use a tenant-local document under a source folder and a distinct
destination folder: MV-ALLOW, MV-NO-CHILD, MV-NO-SOURCE, MV-NO-DESTINATION,
MV-DENY-DESTINATION, MV-FIELD-CHILD, MV-POST-DENY and MV-ROLLBACK.
The first commits; missing/denied/field-only permissions deny; rollback rejects
a final fence after actual reparenting. Authorization requires document:move,
folder:remove on the source and folder:accept on the destination. Post-state deny
checks the destination in the moved child's trusted ancestry/facts.

The oracle checks actual persisted parent, version 1→2, sharing revision 0→1,
unchanged title, owner and direct membership, unchanged parent rows, one receipt,
one move event and one lifecycle/audit record. Denial/rollback must leave the
whole observed state unchanged. Exact-intent replay returns the same receipt and
keeps persisted state; conflicting postVersion fails with IDEMPOTENCY_CONFLICT.
Receipt result and event payload must bind the actual child and source/destination.

## Frozen history/recovery corpus

The successful move's event is recovered through two quarantine/requeue cycles.
First cycle uses captured operator {type: service, id: conformance-operator}; second
uses an unattributed factory and records null. The fixture advances the outbox's
initial generation to 9007199254740992 before claims, solely to exercise exact
integer handling above Number.MAX_SAFE_INTEGER. Four history records must preserve
correct resulting generations, distinct deterministic IDs, action/reason/operator,
ordering and timestamps. Page sizes 1, 2 and 3 must exhaust the identical four-row
history with exclusive generation cursors. Retained receipt/event/payload are
unchanged; final acknowledgement leaves no new claim or operator-history record.

Stale delivery/quarantine/duplicate tokens must return false/undefined and leave
full persisted outbox, dead-letter and operator-history snapshots unchanged.
Negative controls deliberately falsify a persisted move parent, a persisted
history attribution/generation, and stale-attempt persisted state; each must fail
admission with a specific diagnostic. Prior false-allow and v2 controls remain
available in their versioned runners.

## Boundaries and evidence

Identity is a complete local SQL projection. Stable fixtures use no competing
writers. Rollback uses a test-driver final-fence rejection after observing the move.
No new worker pump or consistency-token runtime is exercised. Cross-tenant moves,
recursive moves, remote authority, arbitrary invitation workflows, concurrent
revocation/expiry races and external sink exactly-once delivery remain unmodeled
or unsupported as identified in the accompanying versioned capability ledger.
No performance or release-readiness claim follows from this profile.

Reports retain the exact baseline/profile, source/lock hashes, actual driver/DB
metadata, all prior evidence, positive and negative results. Full affected testkit,
PostgreSQL and SQLite verification must pass unchanged coverage/timeouts; optional
PostgreSQL skips never count as CLI admission. Missing fixture configuration fails.

A deliberately failed history append during the first quarantine must roll back
the entire transition; full outbox/dead/history snapshots must remain unchanged.
This fault is injected only in the test driver's executor wrapper. Counterfeit
missing/extra history records, attribution/generation and retained event payload
are independent rejection cases. Expected values are declared by this profile,
not derived from production authorization decisions.

## Additive contract amendment: decimal digit-length boundary

Coordinator-authorized before executing the amended admission profile. Preserve the
original `9007199254740992` run and require a second complete shared move/history run
starting at `9999999999999995`. Its four expected history generations are
`9999999999999997`, `9999999999999998`, `10000000000000000`, `10000000000000001`,
in that integer order. The same page sizes 1/2/3 must exhaust exactly those records
without omissions or duplicates. Both runs are mandatory for v3 admission.

An exploratory real-driver reproduction exposed a baseline ordering defect:
`ORDER BY generation` resolved to the projected text alias. Preserve that failing
reproduction as red evidence; the SDK owner supplies the production correction.
Conformance does not alter the journal. The original-range passes do not establish
digit-boundary correctness and cannot substitute for the amended profile.

## Evidence revision 2: successful physical history

The original frozen v3 artifact is superseded because its oracle admitted correct
API histories alongside missing/incorrect physical history. Preserve the independent
review's original false-admission reproduction. Revision 2 introduces typed SQL
recovery snapshots normalized independently from `inspectOperatorActions`.

Each successful quarantine/requeue captures physical history immediately (prefix
sizes 1/2/3/4), followed by an explicit final snapshot with exactly four rows.
Failed append snapshots require zero rows; every stale snapshot requires its precise
phase prefix. Physical records independently satisfy environment/event IDs, exact
BigInt generations, deterministic action ID, action, captured/null attribution,
reason and valid timestamp, then cross-check the corresponding API records. Missing,
extra or incorrect physical records fail even when API history is correct. Direct
SQL orders by the qualified integer column, never its projected text alias.

Distinct CLI controls `--inject-physical-missing`, `--inject-physical-extra` and
`--inject-physical-corrupt` alter physical observations only, in both mandatory
ranges. Each must fail with `PHYSICAL_HISTORY_*` and `BOUNDARY:PHYSICAL_HISTORY_*`
diagnostics. The existing API-history and persisted-move controls remain required.
