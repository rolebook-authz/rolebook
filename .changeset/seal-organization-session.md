---
"@rolebook/better-auth": patch
---

`getRolebook(auth).forRequest()` on an organization kit now accepts only the session result that the registered `rolebook(kit)` plugin's own endpoint made for that call, as single and membership-table kits already do. If a Better Auth hook replaces, copies or replays that result, the call rejects with `RolebookUnauthenticatedError`. Hooks that rewrite headers, such as `bearer()`, and hooks that leave the result alone, such as `tanstackStartCookies()`, keep working. A test double that returns its own `rolebookSession` value is now refused: use the endpoint of the real plugin.

The `CUSTOM_SESSION_UNSUPPORTED` error from `@rolebook/better-auth/core` names every plugin and hook it refuses in one message, with every trusted read they need. For a request hook it says to pass both `resolveSession` and `getMember`, or to bind a server auth instance without hooks. Which configurations are refused has not changed.

Skills unchanged: the setup guidance for the Core binding still applies, and no skill describes the session result or this error message.
