# Contributing

Rolebook is open source under the [Apache License 2.0](./LICENSE). All contributors are expected
to follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Before opening a pull request

- **Bug reports and feature requests:** Open a GitHub issue with a failing test case or minimal
  policy reproduction. For public API changes or new packages, open an issue first so design and
  trust-boundary trade-offs are agreed before implementation.
- **Questions and usage help:** Use GitHub Discussions.
- **Security vulnerabilities:** Never open a public issue, discussion, or pull request. Follow
  [SECURITY.md](./SECURITY.md).

## Branch workflow

- Branch from **`main`** and open pull requests against **`main`**. Merging to `main` does not
  publish packages; releases are gated by changesets, full verification, and manual OIDC
  publication (see [docs/RELEASING.md](./docs/RELEASING.md)).
- Keep pull requests focused and small.

## Documentation

Keep the root README short enough to help someone choose Rolebook and run one Core example.
Document new behavior, options, compatibility and migrations in [the guides](docs/site).
Link to the published guide from the README only when it helps a new reader choose a starting point.
Keep repository tooling in [the maintenance guide](docs/MAINTAINING.md).

## Local setup (clone to green)

Repository development uses **Bun 1.4.3** (`bun --version`) and Node.js 24+ for consumer runtime
checks.

```bash
bun ci
bun run check
bun run typecheck
bun run build
bun test tests/v4-*.test.ts
```

Run `bun run build` before tests: recipe and package tests import built outputs from `dist/`.
To verify a single workspace package:

```bash
bun run workspaces -- verify --package @rolebook/sharing
```

PostgreSQL contract tests skip unless `ROLEBOOK_POSTGRES_TEST_URL` is set. Full repository
verification has stricter toolchain requirements than the core checks above:

- `bun run test:coverage` requires exact Bun **1.4.3** and a cached Node **24.0.0** binary.
- `bun run workspaces -- verify` runs PostgreSQL contract suites against **PostgreSQL 18**.
- `bun run verify:packages` requires **npm 10.9.9**.
- `tests/v4-workflow-lint.test.ts` downloads `actionlint` if not already cached.

Deep CI, release, and workspace details live in [docs/MAINTAINING.md](./docs/MAINTAINING.md).

## Changesets

Public packages use independent versions (starting at `1.0.0`).
When a pull request changes published package code, add a changeset:

```bash
bun run changeset -- --package @rolebook/sharing --type patch --summary "Describe the change"
```

See [docs/RELEASING.md](./docs/RELEASING.md) for semantic versioning rules and peer-range
expectations.

## Security and trust-boundary review bar

Changes to the core evaluator (`src/`), tenant isolation, sharing adapters, SQL migrations, or
fail-closed validation carry a higher review bar:

- State which authorization outcome or invariant changes.
- Include targeted tests proving denial, cross-tenant isolation, or fail-closed rejection.
- Read [docs/SECURITY_MODEL.md](./docs/SECURITY_MODEL.md) before modifying trust-boundary code.

## Developer Certificate of Origin (DCO)

All contributions to this repository are licensed under the [Apache License 2.0](./LICENSE) (see
Section 5 of the license) and require a [Developer Certificate of Origin 1.1](https://developercertificate.org/)
sign-off. Sign off each commit with `git commit -s` to append:

```text
Signed-off-by: Your Name <your.email@example.com>
```

By adding `Signed-off-by`, you certify that you wrote the contribution or otherwise have the right
to submit it under Apache-2.0.

## AI-assisted contributions

AI tools are welcome as coding assistants, but contributors are fully responsible for what they
submit:

- Read, understand, and locally test every line of your pull request.
- Disclose AI-generated work when relevant in the pull request description.
- Do not submit unreviewed bulk or autonomous pull requests, especially to security-critical code.
