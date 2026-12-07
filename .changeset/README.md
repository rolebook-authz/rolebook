# Changesets

`bun run changeset` writes a release note. Versions stay independent: `fixed` and `linked` are
empty, core stays on 4.x, and the other public packages stay on their own 0.x lines.

A breaking change in a 0.x package is a **minor** changeset. A patch is a compatible fix. Do not
use `major` on a 0.x package. That would publish 1.0.0, and release preparation rejects it.

A peer range of a Rolebook package changes only when that dependent has its own minor changeset
in the same plan. A dependency-only patch must not rewrite one.

`bun run release:status` prints the plan. `bun run release:prepare` applies it in a copy and
writes a patch. It does not publish, tag, commit, or push. The procedure is
[docs/RELEASING.md](../docs/RELEASING.md).

Pull requests do not require a changeset until the first public npm release. An empty changeset
(`bun run changeset -- --empty --summary "Docs only"`) is how an intentional non-release is
recorded once that check exists.
