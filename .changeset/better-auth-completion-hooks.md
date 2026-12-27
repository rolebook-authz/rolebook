---
"@rolebook/better-auth": patch
---

`createBetterAuthCoreBinding` now refuses a Better Auth plugin that registers an auth-completion hook, the one a plugin registers outside its `hooks` option, as it already refuses request hooks. The refusal is `CUSTOM_SESSION_UNSUPPORTED` and names the plugin. Pass both a trusted `resolveSession` and a trusted `getMember`, or bind a server auth instance without that plugin. Better Auth 1.7 never runs these hooks, so no supported version returned a wrong session or member. The supported range is still `>=1.7.14 <1.8`.

Skills unchanged: the setup steps for the Core binding are the same, and no skill describes which hooks it refuses.
