---
"@rolebook/console-connector": patch
---

`startConsoleConnector` now reads its options as `createConsoleConnector` does: each once, by name. Before, it ignored an option that was inherited or not enumerable. Each property of `audit` and `connector` is also read once at creation. `schema` is validated and copied at creation, and the properties of `connector` are copied. The `audit` settings, `toEvent` and the reference to `outbox` are captured, so replacing one of those properties later no longer changes what the connector uses. `toEvent` still runs with your original `audit` object as `this`, so it sees later changes to that object, and `audit.outbox` remains a live reference to the object you pass.

Skills unchanged: no skill describes how the connector reads its options.
