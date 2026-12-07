# Rolebook capability ledger — document profile v3

Historical provenance baseline (pre-publication): `c25bd402fd7743d90b11c851960b075aba4768b1`.
Declared profile: `sharing-document-v3`, evidence revision 2, including unchanged v2 and v1 admission.
Release status: **unpublished artifacts**. A local pass is not a package release,
production rollout, external delivery guarantee, or completion of broader ROLEBOOK-66.

## Classification

| Capability | Baseline status | Profile verification / boundary |
| --- | --- | --- |
| Local scoped policy decisions, deny precedence, field and pre/post-state checks | Implemented + verified in the declared profile | Retained v1 corpus and oracle; stable fixtures only |
| Raw and managed updates; receipts/replay/conflict/rollback | Implemented + verified in the declared profile | Retained v1 evidence |
| Stable exhaustive accessible-document listing | Implemented + verified in the declared profile | Retained v1 registered page sizes; no concurrent writers |
| Managed deletion, physical cleanup, retained receipt/event/audit/floor | Implemented + verified in the declared profile | Retained v2 deletion corpus, including denied and final-fence rollback cases |
| Recreation-safe deletion replay | Implemented + verified in the declared profile | Retained v2 same-key replay and old-incarnation rejection |
| Quarantine/requeue and stale-token fencing | Implemented + verified in the declared profile | Retained v2 plus v3 full persisted state snapshots, now including operator history |
| Managed same-tenant single-parent move | Implemented + verified in the declared profile | v3 source, destination and child authorization; post-state deny; parent/version/revision/grant integrity; one receipt/event/lifecycle/audit; rollback and replay |
| Attributed/unattributed operator history | Implemented + verified in the declared profile | v3 two cycles, captured identity/null, exact records and event retention, failed append rollback |
| Exact operator-history generation pagination | Implemented; verified only with the recorded SDK correction | Mandatory v3 original high range plus decimal digit-length boundary; c25bd40 fails boundary ordering and exhaustive paging. Combined verification requires the separately recorded SDK correction |
| PostgreSQL local transactional authority | Implemented + verified in the declared profile | Real restricted-role PostgreSQL, unique disposable schema; profile does not substitute PGlite evidence |
| Bun SQLite / file-backed libSQL authority | Implemented + verified in the declared profile | Same collector/oracle on each actual file-backed driver |
| Remote identity inside protected transaction | Unsupported | Protected authority requires the complete local transactional projection; not modeled as eventual remote correctness |
| Generated/user-trigger managed target projections | Unsupported | Outside the admitted managed target contract; v3 does not retest every schema-admission case |
| Cross-tenant or recursive managed moves | Unsupported by this bounded managed-move API | No cross-tenant/recursive promise; broader sharing lifecycle APIs are distinct |
| Concurrent revocation/expiry/final-state races | Harness-unmodeled | Product has separate focused tests; stable v3 conformance does not attest to all histories |
| Ambiguous COMMIT / lost-response fault | Harness-unmodeled in v3 | Replay is covered; no transport-level ambiguous-COMMIT injection in this profile |
| Worker pump, cancellation/backpressure and consistency-token runtime | Harness-unmodeled / excluded next-slice ownership | No claim about implementations added after this exact baseline |
| External sink exactly-once delivery | Unsupported as a profile guarantee | Event retention and fencing do not establish external side-effect exactly-once behavior |
| Invitation workflows, batch operations, hierarchy/groups beyond fixture scope | Harness-unmodeled | Cleanup fixtures and supplied ancestry are not broad workflow conformance |
| Performance benchmarks | Unmeasured | No benchmark or invented measurements |

## Known baseline defect and correction dependency

The unchanged c25bd40 journal projected generation as text and ordered by that
alias. The mandatory digit-length boundary exposes wrong integer ordering and
omitted/duplicated pages on the actual SQL driver. Preserve exploratory and mandatory
red evidence. The SDK owner supplies the production correction; this conformance
patch never changes production journals. A passing amended v3 report must identify
the correction overlay and its hashes in the surrounding evidence manifest. It
cannot be presented as a pass of unmodified c25bd40.

## Evidence qualification

“Implemented” above records the existing exact baseline contract, not admission by
itself. “Implemented and verified in this declared profile” applies only when all
three final positive v3 reports have `admitted: true`, all their nested v1/v2 cases
pass, each independent negative report has its required diagnostic, and focused PostgreSQL plus full testkit/SQLite gates pass unchanged thresholds/timeouts. The frozen handoff identifies
those reports by SHA-256 and captures actual DB/driver/runtime versions, source and
lock hashes, commands and exit codes. The revision-2 handoff records the final testkit/SQLite/focused PostgreSQL counts
and actual three-driver reports on the corrected combination. The earlier full PostgreSQL attempt failed two
existing concurrency timeouts and was explicitly interrupted; it is not a pass.
The coordinator owns the mandatory final combined full PostgreSQL gate. Intermediate
development reports are not final evidence.

The testkit oracle consumes complete typed observations from a trusted harness.
It is not an arbitrary JSON validation service and does not independently observe
the database. SQL drivers query actual persisted rows; expected outcomes are fixed
in the versioned corpus, independently of production decisions. The failed history
append and final move fence are explicit harness faults, never production changes.

This ledger scopes only the declared stable document profile above and makes no security,
performance, compliance, or broader runtime claims outside the recorded evidence.

## Superseded evidence qualification

The original frozen v3 oracle failed to independently admit successful physical
history: expected API results plus unchanged but empty/incorrect SQL history could
pass. That artifact and its passing reports are preserved as superseded, not accepted
physical-history evidence. Revision 2 requires normalized physical records at every
successful transition, final state, stale attempt and failed append, independently
checks each phase's expected rows, and cross-checks API results. Separate physical
missing/extra/corrupt negative controls must fail in both required generation ranges.
