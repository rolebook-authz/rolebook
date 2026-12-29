# Changesets

`bun run changeset` writes a release note. Versions stay independent: `fixed` and `linked` are
empty, and every public package follows semantic versioning on its own 1.x line.

A breaking change in a 1.x package is a **major** changeset. A compatible feature is a **minor**
changeset, and a compatible fix is a **patch**. For any future 0.x package, a breaking change is a
**minor** changeset and release preparation rejects `major`.

A peer range of a Rolebook package changes only when that dependent has its own release in the same
plan. A dependency-only patch must not rewrite one.

`bun run release:status` prints the plan. `bun run release:prepare` applies it in a copy and
writes a patch. It does not publish, tag, commit, or push. The procedure is
[docs/RELEASING.md](../docs/RELEASING.md).

The blocking `Check changesets` job requires a changeset that names each published package a pull
request changes. An empty changeset (`bun run changeset -- --empty --summary "Refactor only"`)
records that the whole change releases nothing. Only a release deletes changesets, together with the
version bumps that consume them. To withdraw or replace a pending note, edit its file. Emptying it
covers only the packages it named, so other changed packages still need a changeset. The job's summary
shows the releases that all pending changesets add up to. It is advice for reviewers and blocks nothing.

`changelog.ts` writes the changelog sections. It is the default Changesets generator, except that it
writes the "Updated dependencies" heading once per release.
