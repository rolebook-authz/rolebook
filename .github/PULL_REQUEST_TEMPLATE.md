## Summary

<!-- Explain what changed and why. Link any related issue. -->

## Authorization and trust-boundary impact

- [ ] Does not change evaluation outcomes, fail-closed defaults, SQL migrations, or tenant isolation.
- [ ] Changes evaluation outcomes, fail-closed defaults, SQL migrations, or tenant isolation (explain the invariant and point to the test that proves it).

## Documentation

<!-- For developer-visible changes, link the affected docs/site/ pages. If a fix restores the documented behavior, link the existing section and explain why it still applies. -->

<!-- Runtime changes need docs/site and skills updates or a rationale for each unaffected surface in the changeset. See docs/RELEASING.md#pull-request-coverage. -->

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
