---
"@rolebook/console-connector": patch
"@rolebook/console-protocol": patch
---

Console policy previews now fail with a retryable error when a tenant lookup fails. Preview people counts include each sampled subject once per tenant and direction. The connector keeps an invitation available for redelivery within the original signed window if the socket throws during handoff.

After upgrading Console, enable `readDetails` to request versioned access reads and previews. These preserve inherited grants, unavailable roles and indirect access reasons, and report affected memberships separately from sampled people. Original access commands refuse answers that would omit those details. Original previews flag omitted membership breakdowns as truncated.

Skills unchanged: no Rolebook skill covers Console connector commands or the wire protocol.
