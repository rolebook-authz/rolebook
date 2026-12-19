# @rolebook/better-auth

## 1.3.0

### Minor Changes

- The package now also accepts `@rolebook/sharing-sqlite` 2.x: its `@rolebook/sharing-sqlite` peer range is `^1.0.0 || ^2.0.0`. It creates no executor with `createBunSqliteExecutor` or `createLibsqlExecutor`, the two whose forms change in 2.0.0, and calls only API that 1.x and 2.x both provide, so `@rolebook/sharing-sqlite` 1.x keeps working. `@rolebook/sharing-sqlite` 2.0.0 creates its executors only on a connection or client of their own; see its release notes.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/teams@1.2.0
  - @rolebook/sharing-sqlite@2.0.0
  - @rolebook/react@1.2.0
