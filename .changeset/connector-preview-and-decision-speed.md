---
"@rolebook/console-connector": patch
---

`policy.preview` groups the changed custom roles by tenant in one pass, so a preview over many tenants no longer rescans every changed role for each tenant. `sendDecisionEvents` sends the frame text it already checked against the protocol bounds instead of serializing each frame a second time.

Docs unchanged: previews report the same counts in the same order, and decision batches carry the same bytes.

Skills unchanged: no skill describes how the connector groups preview roles or serializes frames.
