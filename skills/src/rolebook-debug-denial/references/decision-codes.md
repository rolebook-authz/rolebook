# Decision codes

| Code | Usual causes | Look at |
| --- | --- | --- |
| `NOT_GRANTED` | No applicable allow: no assignment at this record or an ancestor; `appliesTo: "self"` on a parent; the scope record missing from the ancestor chain; a field-restricted allow on a request without `field`; a condition false or its fact missing. | Assignments, ancestors, `appliesTo`, conditions. |
| `EXPLICIT_DENY` | A deny matched. A conditional deny also matches when its fact is missing or the condition is unknown. A field deny matches a request without `field`. | `matched` names the role and rule; `via` names a team. |
| `UNKNOWN_ROLE` | Any assignment in the binding, even another user's, names a role the policy does not have. The whole binding denies. | Stored role names vs `policy.roles`. |
| `INVALID_ASSIGNMENT` | A malformed assignment, a role/scope type mismatch, an extra key (a spread row), or more than 256 assignments. The whole binding denies. | The assignment mapper. |
| `RESOURCE_MISMATCH` | The trusted resource has an extra key, or its ancestors do not follow the policy's parent types, or the permission's type is not the record's type. | The resource loader. |
| `INVALID_SUBJECT` | Malformed subject or principals: a duplicate, the subject repeated as a principal, more than 64. | Session mapping, group lookup. |
| `INVALID_REQUEST` | Malformed binding or request: an extra top-level key, `undefined` inside attributes or context, a wildcard permission. Also an internal fault; `onInternalError` tells the two apart. | The call site; add `onInternalError` logging. |
