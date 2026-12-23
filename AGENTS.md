# Agent Instructions

Read [README.md](./README.md) first for project overview, tech stack, and structure.
Trusted inputs stay fail-closed, and tenant data stays isolated. Command details live in
[docs/MAINTAINING.md](./docs/MAINTAINING.md). The trust boundary is
[docs/SECURITY_MODEL.md](./docs/SECURITY_MODEL.md) and
[docs/RESOURCE_SHARING_ARCHITECTURE.md](./docs/RESOURCE_SHARING_ARCHITECTURE.md).

## External documentation

Every agent, including delegates, must use Context7 MCP (`$context7-mcp`) when a
decision depends on a library, framework, database, API, SDK, CLI or cloud service.
Check the relevant behavior before designing or implementing it. Reviewers must
independently check external claims. When judging a finding, verify any disputed
external behavior. Use Rolebook's specifications, code and tests for internal logic.

1. Resolve the library with `resolve-library-id` unless an exact library ID is given.
   Prefer the official source. Query `query-docs` separately for each concept, with
   the project's pinned version where available. Keep queries generic and omit
   credentials, private code, local paths and downstream identifiers.
2. If Context7 is unavailable or lacks the relevant version or detail, consult the
   official documentation directly. Report the limitation and verify version-sensitive
   behavior against the installed dependency when possible.
3. Include the library, version, source links and any fallback in the work report.
   If no external behavior was involved, say so briefly.

Include this requirement in every delegated assignment. Check the returned evidence
before accepting the work, including when a delegate uses a different tool provider.

## GitHub CI and integration

Automatic CI runs on pull requests; full CI is manual. Do not publish or deploy unless explicitly requested.

Make changes on a feature branch created from `origin/main`, sign commits with `git commit -s`
(DCO), and open a pull request against `main`. Review and required GitHub checks must pass
before merging. Do not push directly to `main`.

## Public documentation

Keep the root README focused on evaluating Rolebook and running one self-contained Core example.
Link to `docs/site/` guides for setup options, API details, compatibility and migrations.
Put contributor commands in `docs/MAINTAINING.md`.

When a feature or bug fix changes what developers can do, the results or errors they receive,
or how they configure Rolebook, update the relevant pages under `docs/site/` in the same
pull request. Describe the observable behavior and update affected examples. Link the
updated pages in the PR description. If a fix restores behavior already documented
accurately, link the existing section and explain why it still applies.

## Cloud Agent

`bun` is Bun 1.4.3 for the repository root and workspaces.

On boot the environment starts Docker. Rolebook Console and the `rolebook.dev` marketing site are not in this repository. Public documentation MDX lives in `docs/site/` and is verified with `bun run verify:docs`.

Core checks from the repository root are `bun ci`, `bun run check`, `bun run typecheck`, `bun run build`, and `bun test tests/v4-*.test.ts`, in that order: `bun run build` must run before the tests, because the recipe tests import the built `@rolebook/core` package from `dist/`. Real PostgreSQL contract tests skip unless `ROLEBOOK_POSTGRES_TEST_URL` is set.
