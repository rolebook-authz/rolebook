---
"@rolebook/cli": patch
---

`rolebook what-if --decisions` accepts denials recorded for requests that exceed Core's limits, such as an empty subject ID or more than 64 principals. One such record no longer stops the whole report.

Docs unchanged: the CLI page already says --decisions accepts records as `recordFrom` writes them.

Skills unchanged: no skill covers the guardrail replay.
