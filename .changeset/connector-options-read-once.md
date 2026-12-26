---
"@rolebook/console-connector": patch
---

`startConsoleConnector` now reads its options as `createConsoleConnector` does: each once, by name. Before, it ignored an option that was inherited or not enumerable. The connector also reads the properties of `audit` and `connector` once and keeps its own copy of them and of `schema`, so what it checked at creation is what it uses. Changing one of those objects after the connector was created no longer has an effect. `audit.outbox` is still called on the object you pass.

Skills unchanged: no skill describes how the connector reads its options.
