---
"@rolebook/sharing-postgres": patch
---

Keep the exact membership expiry of a consumed invitation on every PostgreSQL driver. With postgres.js or PGlite, a `membershipExpiresAt` in the years 1 to 99 was read back as a year such as 2040 when the invitation was accepted, so a membership that had already expired could grant access. An expiry the store cannot read, such as `infinity`, still refuses the invitation.

Skills unchanged: no skill sets an expiry in those years.
