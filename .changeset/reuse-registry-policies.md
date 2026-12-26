---
"@rolebook/decision-service": patch
---

`replaceRegistry` no longer recompiles a policy whose bytes are identical to one in the current registry or to another scope's in the same call, so adding a grant or a scope blocks the event loop far less. The bytes are still copied, size-checked and hashed on every call, and every grant, generation and history check is unchanged. Compiled policies are kept only while the current registry uses them.

Skills unchanged: no installed skill gives advice about the cost of replacing a registry.
