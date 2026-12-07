# Agent Instructions

Read [README.md](./README.md) first for project overview, tech stack, and structure.
Trusted inputs stay fail-closed, and tenant data stays isolated. Command details live in
[docs/MAINTAINING.md](./docs/MAINTAINING.md). The trust boundary is
[docs/SECURITY_MODEL.md](./docs/SECURITY_MODEL.md) and
[docs/RESOURCE_SHARING_ARCHITECTURE.md](./docs/RESOURCE_SHARING_ARCHITECTURE.md).

## GitHub CI and integration

Automatic CI runs on pull requests; full CI is manual. Do not publish or deploy unless explicitly requested.

Make changes on a feature branch created from `origin/main`, sign commits with `git commit -s`
(DCO), and open a pull request against `main`. Review and required GitHub checks must pass
before merging. Do not push directly to `main`.

## Cloud Agent

`bun` is Bun 1.4.3 for the repository root and workspaces.

On boot the environment starts Docker. Rolebook Console and the `rolebook.dev` marketing site are not in this repository. Public documentation MDX lives in `docs/site/` and is verified with `bun run verify:docs`.

Core checks from the repository root are `bun ci`, `bun run check`, `bun run typecheck`, `bun run build`, and `bun test tests/v4-*.test.ts`, in that order: `bun run build` must run before the tests, because the recipe tests import the built `@rolebook/core` package from `dist/`. Real PostgreSQL contract tests skip unless `ROLEBOOK_POSTGRES_TEST_URL` is set.
