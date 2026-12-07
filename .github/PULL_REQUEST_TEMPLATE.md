> **Base branch:** Open pull requests against **`qa`** (the integration branch), not `main`.

## Summary

<!-- Explain what changed and why. Link any related issue. -->

## Authorization and trust-boundary impact

- [ ] Does not change evaluation outcomes, fail-closed defaults, SQL migrations, or tenant isolation.
- [ ] Changes evaluation outcomes, fail-closed defaults, SQL migrations, or tenant isolation (explain the invariant and point to the test that proves it).

## Verification

<!-- List the commands you ran (for example `bun run check`, `bun run typecheck`, `bun run build`, package tests). -->

- [ ] Verified locally (`bun run check`, `bun run typecheck`, `bun run build`, and relevant tests).

## Release impact

- [ ] Changeset added (`bun run changeset`), or
- [ ] No package release needed (docs, tests, CI, or internal tooling only).

## Review checklist

- [ ] I have read and understand every change in this pull request (including any AI-assisted edits).
- [ ] Public docs and security docs remain accurate if behavior or configuration changed.
- [ ] Commits are signed off under the Developer Certificate of Origin (`git commit -s`, see `CONTRIBUTING.md`).
