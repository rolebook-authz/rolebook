---
"@rolebook/console-connector": patch
---

`startConsoleConnector` now checks the environment before reading the `state` factory. It and `parseConnectorEnvironment` read each setting once, so a getter cannot replace a value between the presence check and validation. Non-string settings other than `undefined` are refused by name. The connector also binds the state store's `admitCommand` method on its first read.

Skills unchanged: no Rolebook skill covers connector startup or state store methods.
