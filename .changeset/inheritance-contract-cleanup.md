---
"@rolebook/sharing-testkit": patch
---

When an inherited-access contract case fails and the fixture's `close()` fails too, `run()` now rejects with an `AggregateError` that holds the case's error and then the `close()` error, with the case's error as its `cause`. Before, the `close()` error replaced the case's error. If only one of them fails, that error still reaches the caller unchanged.

Skills unchanged: no skill describes how a contract case closes its fixture.
