---
"@rolebook/sharing": minor
"@rolebook/sharing-postgres": minor
---

Use `directMembershipOnly: true` on PostgreSQL authorized key reads to list resources the actor joined. Only live direct memberships count toward the 2,000-candidate limit. Core still applies all grants and denies.

Pass `resourceIds` to check up to 200 application-selected IDs, optionally combined with the membership filter. The callback receives distinct allowed IDs in input order. Missing and inaccessible IDs are both omitted.
