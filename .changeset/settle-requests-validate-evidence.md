---
"@rolebook/server": patch
"@rolebook/ai": patch
"@rolebook/console-connector": patch
"@rolebook/better-auth": patch
"@rolebook/migrate": patch
"@rolebook/teams": patch
---

Webhook workers can retry after a stalled response read or cancellation. Scope reads time out even when a custom transport ignores cancellation. Cancelled edits stop before the next update, and the Console connector handles rejected listener promises.

Cutover checks reject malformed retained samples and acknowledgments. Team member pages reject invalid IDs anywhere in the team and keep the number of rows returned by the database bounded.

Skills unchanged: these fixes preserve the documented application setup and integration steps.
