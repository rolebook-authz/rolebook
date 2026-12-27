---
"@rolebook/http": patch
---

`parseStrictJson` no longer runs `JSON.parse` again for every object key. Only a key written with an escape is decoded separately, so an ordinary body is parsed once. Duplicate keys are still refused however they are spelled, and so is nesting deeper than 64 levels.

Docs unchanged: `parseStrictJson` accepts and refuses the same bodies, as already documented.

Skills unchanged: no skill step depends on how keys are parsed.
