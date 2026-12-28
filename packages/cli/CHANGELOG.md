# @rolebook/cli

## 1.5.0

### Minor Changes

- `rolebook init` sets up TanStack Start. It detects `@tanstack/react-start` after Next.js and before Hono, or takes `--framework tanstack-start`. A Start project that `init` treated as Hono or plain Node before now gets the Start files.

  - Core gets a server-only policy and authorizer, and a request middleware that answers 401 until you fill in `getBinding`.
  - Sharing gets the route `api/sharing/$.ts` over `@rolebook/server/tanstack-start`, or `api/auth/$.ts` for Better Auth with `tanstackStartCookies()` last, and a webhook route for Clerk and WorkOS organizations.
  - `init` stops before it writes anything if the project has `@tanstack/react-start` before 1.168.0, or needs the Sharing route and has `@rolebook/server` before 1.4.0.

  Skills unchanged: the agent skills set up an application by hand and do not describe the `init` recipes.

## 1.4.0

### Minor Changes

- `rolebook migrate casbin --emit-plan --json --import-id <id> --resource-type <type>` plans the import of a recognized Casbin model and policy. It prints the plan, or creates a new private file with `--out <path>` and never replaces an existing one. The file appears there only once it is complete. A refused plan exits 1 with redacted JSON and writes nothing. It needs `@rolebook/migrate` 1.1.0 or later. The check without `--emit-plan` and `rolebook migrate plan` are unchanged.

  Skills unchanged: no skill describes the migrate commands.
- `rolebook migrate casbin --model <path> --policy <path>` checks a Casbin model and its policy CSV with `@rolebook/migrate/casbin` and prints a report, or JSON with `--json`. It exits 0 when the files are recognized, 1 when they need review or are refused, and 2 when the command could not run. It needs `@rolebook/migrate` 1.1.0 or later. `rolebook migrate plan` is unchanged.

  Skills unchanged: no skill describes the migrate commands.

### Patch Changes

- `rolebook what-if --decisions` accepts denials recorded for requests that exceed Core's limits, such as an empty subject ID or more than 64 principals. One such record no longer stops the whole report. `what-if` also refuses contradictory records whose decision `code` disagrees with `coreAllowed` (other than `GUARDRAIL_ERROR`) or that list enforced or monitored guardrails when `coreAllowed` is `false`.

  Docs unchanged: the CLI page already says --decisions accepts records as `recordFrom` writes them.

  Skills unchanged: no skill covers the guardrail replay.
- Plan a compatible `@rolebook/sharing` when a project declares `@rolebook/ai`, `@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai` or `@rolebook/mcp`, which need `@rolebook/sharing` `^2.1.0` (2.1.0 or later within 2.x). In Sharing mode, `rolebook init` now adds `@rolebook/sharing` at `^2.1.0`, also with `--accounts individual`. On SQLite and PostgreSQL, it exits with status 2 and names the packages to update if the project declares an older `@rolebook/sharing`, or another package that may only accept Sharing 1.x. On SQLite, an outdated SQLite adapter or a companion covered by the SQLite checks is reported first, with the version to install. An installed version no longer hides a declared range that excludes it, such as `@rolebook/sharing@2.0.1` with 2.1.0 installed. Core mode is unchanged.
- When the MCP `apply_change` tool retries a change whose first attempt got no clear answer, and the server refuses the retry as `STALE_PREVIEW`, the message no longer says that the earlier attempt was not applied. The server can lose its record of a change that did apply, for example when the item was deleted and created again, so the message now says that this retry changed nothing, that the earlier attempt's outcome is still unknown, and to check the current access with `describe_access`. The code, and the message for a first attempt, are the same as before.

  `rolebook test matrix --snapshot` checks a snapshot with many roles or permissions in time proportional to its number of cells. `rolebook test` creates and binds one authorizer for each list case instead of one for each candidate. What either command accepts, refuses and reports is unchanged.

  Skills unchanged: no skill describes the retry message, snapshot checks or how list cases run.
- The MCP server reads a large message that arrives in many small fragments much faster. It no longer searches and measures all the text received so far again for each fragment. The 1 MiB limit per message, the errors and the order of the answers are unchanged.

  Docs unchanged: the MCP page already states the message format and the 1 MiB limit, and both still apply.

  Skills unchanged: no skill describes how the MCP server reads its input.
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
  - @rolebook/sharing-postgres@1.4.1
  - @rolebook/guardrails@1.0.2
  - @rolebook/sharing-sqlite@2.1.0
  - @rolebook/migrate@1.1.0
  - @rolebook/sharing@2.2.0
  - @rolebook/core@1.3.1
  - @rolebook/client@1.2.2
  - @rolebook/http@1.2.2

## 1.3.2

### Patch Changes

- Keep the generated Node server running when a request fails. The `sharing-route.ts` that `rolebook init`
  writes for Express, Fastify and plain Node left errors unhandled. On Express and plain Node, a client
  that disconnected during its request, or sent a method or URL the web `Request` refuses, could stop the
  process. On Fastify such a request got no answer. The adapter now
  answers 400 for a request it cannot read and 500 for an unexpected failure, which it logs. It also
  answers 400 for a target that names another host, such as `//other.example/path`, which replaced
  `PUBLIC_ORIGIN` in the same-origin check. It now throws at startup when `PUBLIC_ORIGIN` is not an
  `http:` or `https:` URL, such as `localhost:3000`, which made it refuse every request. The WorkOS
  `context.ts` now treats a cookie that is malformed or is not a sealed session as no session.

  **Update existing projects.** `init` never overwrites a file, so upgrading the CLI does not change the
  files it wrote earlier. Move `sharing-route.ts`, and `context.ts` if you use WorkOS, out of the way. Run
  `rolebook init` again with the same options, then restore your own changes.

  `init` now says when `package.json` needs `"type": "module"` to run the migration with `tsx`.
  `rolebook what-if` accepts field names of up to 512 characters, the same limit as Core. The MCP Registry
  listing names the current CLI version.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/core@1.3.0
  - @rolebook/sharing-postgres@1.4.0
  - @rolebook/sharing@2.1.0
  - @rolebook/sharing-sqlite@2.0.3
  - @rolebook/guardrails@1.0.1
  - @rolebook/http@1.2.1
  - @rolebook/client@1.2.1

## 1.3.1

### Patch Changes

- Rename `@rolebook/connector` to `@rolebook/console-connector` and `@rolebook/connector-protocol` to `@rolebook/console-protocol`. The old packages end at 1.1.0. To upgrade, replace the dependencies and change the package names in your imports: the exported names, the settings and the state tables, with their default `rolebook_connector` prefix, are the same. Without a `connector` option, the connector now introduces itself to the console as `@rolebook/console-connector`.

  Stop every process running `@rolebook/connector` before you start `@rolebook/console-connector`: running both against one state store or outbox is not supported. Do not mix the old and new packages in one application. A state store created by `@rolebook/connector` typechecks in the new connector, but receipts then no longer commit inside Sharing's transaction, and a late change can commit after a newer one.

  `rolebook init` recognizes `@rolebook/console-connector` as a package that accepts Sharing 2.x, and still recognizes `@rolebook/connector`.

  Docs changed: https://rolebook.dev/docs/connect-to-rolebook-console explains how to upgrade; https://rolebook.dev/docs/installation and https://rolebook.dev/docs/cli use the new names.
  Skills unchanged: no skill covers the Console connector.
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing@2.0.2
  - @rolebook/sharing-postgres@1.3.1
  - @rolebook/sharing-sqlite@2.0.2
  - @rolebook/core@1.2.0
  - @rolebook/client@1.2.0
  - @rolebook/http@1.2.0

## 1.3.0

### Minor Changes

- Add an individual account setup for Clerk and Better Auth with PostgreSQL. Pass --accounts individual to init to share projects without organizations.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@2.0.1
  - @rolebook/sharing-postgres@1.3.0
  - @rolebook/sharing@2.0.1
  - @rolebook/client@1.2.0
  - @rolebook/http@1.2.0

## 1.2.0

### Minor Changes

- `schema`, `migrate plan` and `doctor --db` now accept both 1.x and 2.x of the optional `@rolebook/sharing-sqlite` peer. Existing projects can keep 1.x for those commands. New SQLite projects use 2.x. Better Auth projects can keep an existing compatible 1.2.x worker setup, including a workspace root installation, and receive an upgrade reminder.

  When a Better Auth project declares SQLite 2.x but still has 1.2.1 installed, `init` asks for the declared upgrade before generating files.

### Patch Changes

- Better Auth with SQLite keeps the application's connection separate from Rolebook's worker connections. The migration instructions use Bun even when another package manager installed the project. The SQL preview excludes Better Auth's own migrations.
- `init --db sqlite` adds `@rolebook/sharing-sqlite` at `^2.0.0`. The Bun recipe enables WAL and uses checked workers. Clerk and WorkOS on SQLite require `--package-manager bun` and Bun at runtime. On Node choose PostgreSQL.

  `init` keeps existing declarations. Except for existing Better Auth worker setups on `^1.2.0`, it requires each adapter range to allow a stable 2.x release and checks the nearest installed copy from the generated files, including nested and hoisted copies. Registry aliases are checked against the target range, including uppercase `NPM:` aliases. An incompatible range, malformed selector or unverifiable installed version stops the command with status 2 before files are written or packages installed. For a tag, Git URL, workspace or file reference without an installed copy, the plan includes a reminder to check the resolved version.

  SQLite recipes add `@rolebook/better-auth` at `^1.3.0` and `@rolebook/cli`, `@rolebook/sharing-clerk` and `@rolebook/sharing-workos` at `^1.2.0` when selected. Before writing files, `init` checks declared ranges and installed versions for those packages and `@rolebook/teams` (`^1.2.0`). It reports incompatible packages with upgrade instructions and flags uninstalled declarations for verification.

  SQLite `migrate.ts --print` previews Rolebook SQL without opening the database. `doctor --db` accepts equivalent resource keys reused by migrations and detects incompatible indexes with the generated name.

  The plan identifies the selected SQLite library and warns against mixing drivers for the same file in one process. It checks generated companion imports for shadowing, checks the optional libSQL client against the supported 0.17.x range and flags adapter ranges that a lockfile could resolve to 1.x.
- For custom sign-in outside Bun, `init --db sqlite` uses the local libSQL adapter directly with its own client. Use an absolute file URL in `SQLITE_URL`. Worker-only listing requires Bun. Use a separate client for application queries. To commit an application write together with Rolebook's changes, use the transaction provided by `withLifecycleTransaction()`, `withImmediateTransaction()` or a mutation's `hooks.beforeCommit`.
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@2.0.0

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

## 1.0.2

### Patch Changes

- Include an unavailable subject among the possible reasons for an inspection refusal.

## 1.0.1

### Patch Changes

- access list says No matches on this page for an empty continuable or later page; the global empty message is only for an exhausted first page
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @rolebook/sharing-sqlite@1.1.0
  - @rolebook/sharing-postgres@1.1.0
  - @rolebook/client@1.1.0
  - @rolebook/sharing@1.1.0
  - @rolebook/http@1.1.0
