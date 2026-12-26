---
"@rolebook/cli": patch
---

`rolebook what-if --decisions` accepts denials recorded for requests that exceed Core's limits, such as an empty subject ID or more than 64 principals. One such record no longer stops the whole report. `what-if` also refuses contradictory records whose decision `code` disagrees with `coreAllowed` (other than `GUARDRAIL_ERROR`) or that list enforced or monitored guardrails when `coreAllowed` is `false`.

Docs unchanged: the CLI page already says --decisions accepts records as `recordFrom` writes them.

Skills unchanged: no skill covers the guardrail replay.
