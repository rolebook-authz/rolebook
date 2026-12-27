---
"@rolebook/sharing-postgres": patch
---

Strict pages check each returned membership against the requested principals with an index instead of a scan, so dense pages for a subject in many groups hydrate faster

Docs unchanged: page contents, order, limits and refusals stay as documented
Skills unchanged: no setup, configuration or troubleshooting step changes
