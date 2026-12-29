---
"@rolebook/console-connector": minor
"@rolebook/console-protocol": minor
---

Deprecate sending decision events to Rolebook Console. In `@rolebook/console-connector`, the `enableDecisionEvents` option and the `sendDecisionEvents()` method are now marked `@deprecated`. In `@rolebook/console-protocol`, so are `DecisionEventWire`, `DecisionBatch`, `DecisionAck` and `DecisionNack`; the `decision.events` capability and the `decisionEvents` field of `hello.ok` are deprecated in the README. Nothing is removed and nothing behaves differently: the option is still off by default, and an application that turned it on sends the same frames as before.

These events can report `ALLOWED` for a check that a guardrail then refused, only the primary connection can send them, and they copy decision data out of your application. Keep decision events in your own database instead: pass `createPostgresDecisionEventStore()` from `@rolebook/sharing-postgres` or `createSqliteDecisionEventStore()` from `@rolebook/sharing-sqlite` as the `sink` of the `decisionTelemetry` option in `@rolebook/core`. To record what guardrails decided, use `onDecision` of `createGuardedAuthorizer()` in `@rolebook/guardrails`. Those are not deprecated.

Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console explains the deprecation, what to use instead and what stays supported.
Skills unchanged: no skill covers the Console connector.
