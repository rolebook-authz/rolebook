# @rolebook/decision-service

## 1.0.3

### Patch Changes

- `replaceRegistry` no longer recompiles a policy whose bytes are identical to one in the current registry or to another scope's in the same call, so adding a grant or a scope blocks the event loop far less. The bytes are still copied, size-checked and hashed on every call, and every grant, generation and history check is unchanged. Compiled policies are kept only while the current registry uses them.

  Skills unchanged: no installed skill gives advice about the cost of replacing a registry.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.1
  - @rolebook/scalars-p1@1.0.1

## 1.0.2

### Patch Changes

- Harden the decision service listener, credential and Sharing authority paths, and let unrelated offline checks run at the same time.

  **Check before you upgrade `@rolebook/decision-service`**, if you use its Sharing authority providers.
  The database role needs `SELECT` on `<prefix>_group_graph` (`rolebook_control_group_graph` by default),
  or every tenant answers `unavailable`. A tenant that uses nested teams now answers `unavailable` on purpose.

  `@rolebook/decision-service`:

  - The Sharing authority providers answer `unavailable` for a tenant with a team graph. They read direct memberships only, so a deny held by a parent team was missing and the check could be allowed. The enrollment probe now also reads `<prefix>_group_graph`; database roles with per-table `SELECT` grants need `SELECT` on that table or every tenant will answer `unavailable`.
  - The listener destroys a connection whose client has not read an answer within `requestDeadlineMs` of its turn to be sent, and refuses pipelined requests past a quarter of `maxInFlight` (between 2 and 8) on one connection. One client could hold every request slot.
  - On Node.js 24 before 24.16.0, Node.js 25 and Node.js 26.0, closing a connection with pipelined requests still queued could permanently leak their in-flight request slots until process restart; the listener now releases every open request slot when the socket closes.
  - TLS files named in the environment keep the configuration module's `ca` and `requestCert`. They dropped a client-certificate requirement before. Requiring certificates without a CA is a configuration error, and the container health probe follows the same rule.
  - A JWKS download continues under its own 5 second limit after the request that started it times out, so a key server slower than 500 ms is cached.
  - Stepping the wall clock back no longer extends the JWKS cache or its refresh interval.
  - Repeated header fields named `constructor` or `__proto__` are ordinary fields. They produced a 200 answer without a valid error.

  `@rolebook/offline`:

  - Three or more enforcement checks of different resources under one lease can run together. All but two answered `state_unavailable`. A conflict where only the shared high-water mark advanced is retried, up to 128 attempts for one check, then answers `state_unavailable`. Rollback, equivocation and clock refusals are unchanged.

  Skills unchanged: the installed skills do not cover the decision service listener or offline verification.
- Updated dependencies
  - @rolebook/core@1.3.0

## 1.0.1

### Patch Changes

- Fix `createPostgresSharingAuthorityProvider` with an executor from `createPostgresJsExecutor`. Results with `pg` are unchanged.

  postgres.js double-encoded the holder list, the subject and its groups, causing loads to return `unavailable` whenever PostgreSQL evaluated that list. It also truncated the database clock to milliseconds. When PostgreSQL could finish the membership query without evaluating the holder list, for example on a resource without memberships, an expired identity projection could still be served within that millisecond. An expired projection with `eligible = false` could return `not_found` instead of `unavailable` in the same window. Both parameters now travel as text and are converted by PostgreSQL.

  Docs: the "Load authority from Sharing" table now says a subject without a projection row is `unavailable`, which is what the provider has always returned.
  Skills unchanged: no skill covers this provider, and its options and calls are identical.
- Updated dependencies
  - @rolebook/core@1.2.0
