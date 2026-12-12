# @rolebook/cli

## 1.1.0

### Minor Changes

- `rolebook init` scaffolds new Sharing projects on `@rolebook/sharing` `^2.0.0`, so a new project gets delegation grant writes bound to the receiving audience. Every `@rolebook/*` package it adds beside Sharing starts at the first release whose Sharing peer accepts 2.x (`@rolebook/server`, `@rolebook/client`, `@rolebook/react`, `@rolebook/better-auth`, `@rolebook/sharing-postgres`, `@rolebook/sharing-sqlite` and `@rolebook/sharing-testkit` at `^1.2.0`; `@rolebook/sharing-clerk`, `@rolebook/sharing-workos` and `@rolebook/cli` at `^1.1.0`). Packages already declared in `package.json`, in any dependency section (`optionalDependencies` and `peerDependencies` included), are left as they are and never planned as a new install. When any declared `@rolebook/*` package with a Sharing peer, whatever the recipe and section (also `@rolebook/connector`, `@rolebook/sharing-better-auth` and `@rolebook/teams`, first accepting Sharing 2 at `^1.1.0`, and `@rolebook/http` at `^1.2.0`), may be a release before that first one (its installed version, else the lowest its declared range allows, is older, or its range cannot be read; a package declared in more than one section is held to every declaration, its installed version and each range's lowest version, since npm installs the `optionalDependencies` range over the `dependencies` one), the SQLite recipe without a PostgreSQL adapter adds `@rolebook/sharing` at `^1.1.0` and names each such package. With a PostgreSQL adapter, `init` checks the adapter’s `^1.2.0` range and its Sharing peer (`^1.2.0 || ^2.0.0`) and explains any required upgrade before writing files or installing. A declared `@rolebook/sharing`, in any section, is never changed, and when it is declared in more than one section the plan shows the range npm installs (`optionalDependencies` over `dependencies`).

  The CLI no longer says Rolebook is not on npm. `rolebook init`'s next steps, `rolebook doctor` for a declared but missing package, and the missing-`@rolebook/core` errors now say that Rolebook packages are on npm under the `@rolebook` scope (install `@rolebook/core`, and `@rolebook/sharing` for Sharing), and still warn not to install the unrelated unscoped `rolebook`.
- The package now accepts `@rolebook/sharing` 2.x. Most packages accept `^1.0.0 || ^2.0.0`. The PostgreSQL adapter requires `^1.2.0 || ^2.0.0` for membership transactions, and the test kit requires `^1.1.0 || ^2.0.0`. Sharing 2.0.0 binds delegation grant writes to the receiving audience. The installed Sharing version determines how `@rolebook/connector` answers `access.previewChange`.

  Raised floor for `@rolebook/sharing-testkit`: its published `@rolebook/sharing` peer goes from `^1.0.0` to `^1.1.0 || ^2.0.0`, so it no longer installs beside Sharing 1.0. Its existing `sharingPreviewContract()` expects a missing invitation to preview as `INVITATION_UNAVAILABLE`, which Sharing 1.0 does not answer; a project on Sharing 1.0 must update Sharing to 1.1.0 or later to use this release of the test kit.
- `rolebook migrate plan` on PostgreSQL now qualifies the policy store's tables, indexes and functions by the storage file's `expectedSchema`. Before, it passed only `policyStoreTablePrefix` to the policy-store migrations, so the printed SQL applied under a different `search_path` created the policy store outside `expectedSchema`, where `doctor --db` and the runtime did not find it.

  With `policyStoreTablePrefix` set and an older `@rolebook/sharing-postgres` installed (1.0.0 and 1.1.0 accept the `schema` option and silently emit unqualified SQL), `migrate plan` now prints nothing and exits 2 ("The installed @rolebook/sharing-postgres does not qualify the policy store by expectedSchema"), instead of printing SQL that would create the policy store outside `expectedSchema`. The check reads each step's SQL token by token as PostgreSQL does (comments and string literals are not SQL, a `--` comment ends at a line feed or a carriage return, dollar-quoted bodies are read as SQL of their own, unquoted names are folded to lower case) and requires each of the policy store's eight tables to be the target of a `CREATE TABLE` at the head of a top-level statement (not, for example, `EXPLAIN CREATE TABLE ... AS`) qualified by exactly `expectedSchema`, and every name of one of them to be qualified by it, also where it qualifies a column (`COMMENT ON COLUMN <table>.<column>` is refused); `expectedSchema` followed by a dot is a qualifier, so a schema named like one of the tables is accepted. A column name (`COMMENT ON COLUMN`, `SECURITY LABEL ... ON COLUMN`, PL/pgSQL `%TYPE`) is read as PostgreSQL reads it: a two-part name is `<table>.<column>`, so one that names a policy-store table or whose first part is spelt like `expectedSchema` is refused, and only `<expectedSchema>.<table>.<column>` qualifies a policy-store table there. SQL it cannot read is refused the same way. The policy-store steps are built once, and the plan printed is exactly the one checked.

  Raised floor: the published optional `@rolebook/sharing-postgres` peer goes from `^1.0.0` to `^1.2.0`, because 1.2.0 is the first release whose policy-store migrations honor `schema`. A project on `@rolebook/sharing-postgres` 1.0 or 1.1 that runs `migrate plan` or `doctor --db` must update it to 1.2.0 or later.

### Patch Changes

- PostgreSQL strict listings and authorized key reads accept native UUID resource IDs with text tenant keys. Use `resourceSqlType: "uuid"` and canonical lowercase hyphenated IDs. The listing capability check recognizes supported key columns across adapters.

  The CLI checks each PostgreSQL key against its declared type and requires non-null keys. Text descriptors accept both text and varchar.
- `rolebook doctor` now checks a Rolebook peer range that is a union of caret ranges, such as `^1.0.0 || ^2.0.0` (the form the packages that accept Sharing 1.x and 2.x publish). Before, it reported such a range as unchecked for every installed version, so an incompatible peer only warned and `doctor` could exit successfully. A union matches when any of its caret ranges does; a union with another kind of range is still reported as unchecked unless one of its caret ranges matches.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.0
  - @rolebook/sharing-postgres@1.2.0
  - @rolebook/sharing-sqlite@1.2.0
  - @rolebook/client@1.2.0
  - @rolebook/http@1.2.0
