---
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
---

The internal audit reader now refuses a page with its fixed error when an executor answers with a result, a row or a column that throws while it is read, or with a value that throws while its `then` property is read. Before, the error that was thrown inside that value could reach the caller. A rejection from a callable `then()`, or an error it throws when it is called, still reaches the caller unchanged. If a `then()` settles more than once, only the first settlement counts, as with `await`.

Skills unchanged: no skill describes the internal audit reader.
