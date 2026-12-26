---
"@rolebook/sharing-postgres": patch
"@rolebook/sharing-sqlite": patch
---

The internal audit reader now refuses a page with its fixed error when an executor answers with a result, a row or a column that throws while it is read or awaited. Before, the error that was thrown inside that value could reach the caller. A rejection of the driver still reaches the caller unchanged.

Skills unchanged: no skill describes the internal audit reader.
