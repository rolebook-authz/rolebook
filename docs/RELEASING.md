# Releasing

Public packages use independent versions on their own 1.x lines. A shared compatibility release is
one reviewed plan with a changeset for each package that has to move. It is not a forced shared
version. `fixed` and `linked` in [`.changeset/config.json`](../.changeset/config.json) are empty.

Nothing here publishes to npm automatically. See [Publication](#publication) for the publication
gate and provenance requirement. [`.github/ci/release-inventory.json`](../.github/ci/release-inventory.json)
records the selected version of each public package.

## Versions

A patch is a compatible fix, a minor is a compatible feature, and a major is a breaking change.
For any future 0.x package, a breaking change is a **minor** changeset and release preparation
rejects a major changeset.

Peer ranges of `@rolebook/*` packages, `@rolebook/core` included, have to include the version in the same plan. A
dependency-only patch must not rewrite a peer range. When a breaking release would leave a dependent's
range behind, that dependent needs its own changeset in the plan. `workspace:*` stays in
source. The packed tarball carries a semver range.

An initial publication uses the version already selected in the manifest and must not be combined
with a pending version-bump changeset for the same package. Check `bun run release:status` first;
when the package has no pending bump, record the initial publication with:

```bash
bun run changeset -- --package @rolebook/core --type none --initial --summary "Publish the selected 1.0.0"
```

## Commands

```bash
bun run changeset -- --package @rolebook/sharing --type patch --summary "What changed"
bun run release:status
bun run release:prepare -- --out release-prep
```

`release:status` prints the intended releases. `release:prepare` versions an isolated copy,
checks `bun.lock` with `check-manifest-lock.ts`, builds, packs, and writes `release.patch`,
`release-plan.json`, and tarball digests under `--out`. It builds Core and every workspace the
released packages depend on, released or not, in dependency order inside the copy, using the same
task graph as `bun run workspaces`. Workspace packages resolve to the copy, so no build reads the
checkout's own `dist`. Third-party modules come from the checkout's install, so run `bun ci`
first. It does not commit, tag, push, or
publish. Discard that directory to roll back before publication. A version that has been
published cannot be overwritten. Ship a corrective release instead.

The default branch is `main`. On pull requests, the blocking `Check changesets` job in
`.github/workflows/ci.yml` (`bun run changeset:check -- --base <base-sha>`) validates every
changeset through the release planner and requires either a package changeset or an explicit empty
changeset (`bun run changeset -- --empty --summary "..."`) whenever published `@rolebook/*`
package files change. Docs-only, test-only, CI, SDK, and Dependabot pull requests that do not touch
published package files pass without adding an empty changeset.

## Publication

Public npm publication requires a configured OIDC trusted-publisher workflow with
`publishConfig.provenance: true` against the public `rolebook-authz/rolebook` repository. Nothing in
this document authorizes bypassing provenance.

`.github/workflows/npm-publish.yml` is the manual, tokenless OIDC publish workflow. It runs on
GitHub-hosted `ubuntu-24.04` runners (never self-hosted runners), prepares tarballs in a read-only
`prepare` job, and publishes from the protected `Release` GitHub Environment (`main` branch only,
required reviewer approval, `id-token: write`, and no npm auth tokens). A hand publication from a
maintainer machine cannot satisfy `publishConfig.provenance: true`.

Execute a reviewed release plan as follows:

1. Confirm the `@rolebook` npm org and per-package OIDC trusted-publisher configuration for
   `rolebook-authz/rolebook` (`npm-publish.yml`, environment `Release`).
2. Dispatch `.github/workflows/npm-publish.yml` on `main` with `expected_sha` set to the reviewed
   commit SHA and `dry_run: true` first to verify digests, manifests, and dry-run packing.
3. Dispatch `.github/workflows/npm-publish.yml` with `dry_run: false` and approve the `Release`
   environment gate. `.github/scripts/npm-publish.ts` verifies `sourceCommit`, `patchSha256`, every
   tarball SHA-256, and every packed manifest before publishing each `.tgz` in `artifacts`
   dependency order with `--access public --provenance --ignore-scripts`.
4. Confirm each package’s `dist-tags.latest` matches its planned version. Verify the original
   tarball’s SHA-256 against `release-plan.json`, then compute its SHA-512 SRI and compare it with
   `npm view <name>@<version> dist.integrity`. If a version is still missing or its `latest` tag has not updated,
   the verifier repeats registry reads for pending packages only. It makes up to 11 checks with
   increasing delays capped at one minute (7 minutes 15 seconds of scheduled waiting across the
   release). A visible version with a different integrity hash fails immediately. After a visibility
   timeout, rerun the failed job to verify the original artifacts. The job skips versions already
   published with matching integrity.
5. Tag the reviewed commit only after those versions match. Tags are not created by
   `release:prepare` or `npm-publish.yml`.

`.github/workflows/release-prepare.yml` runs `release:prepare` alone on demand and uploads the
patch, the plan, and the digests without publishing.

## Support, compatibility, and deprecation

- **Supported runtimes and databases.** Runtime and driver floors live in
  [RUNTIME_SUPPORT.md](./RUNTIME_SUPPORT.md) and [MAINTAINING.md](./MAINTAINING.md) (Node.js 24 LTS
  floor for npm packages, Bun 1.4.3 pinned for repository development and CI, PostgreSQL 18 for
  conformance suites, and SQLite or local libSQL `file:` databases for SQLite adapters; see
  [`packages/sharing-sqlite/package.json`](../packages/sharing-sqlite/package.json) for the
  supported `@libsql/client` range, `>=0.17.0 <0.18.0`).
- **Versioning and deprecation.** Public `@rolebook/*` packages follow semantic versioning starting
  at 1.0.0: breaking changes require a major release, and deprecations are documented in release
  notes for at least one minor release before removal. Patch releases never introduce intentional
  breaking changes.
- **Maintainer roles and support commitments.** Amakinto owns release preparation, private security
  triage, and independent assurance sponsorship for this repository. Fixes and security reports are
  evaluated against the default branch on a best-effort basis; this repository does not promise a
  fixed response or remediation SLA.
- **Artifact integrity and provenance.** `release:prepare` records tarball SHA-256 digests and a
  `release-plan.json` for maintainer review. Every public manifest requires
  `publishConfig.provenance: true`, enforced by `.github/workflows/npm-publish.yml` and
  `.github/scripts/npm-publish.ts` over tokenless GitHub Actions OIDC.
- **Independent assurance boundary.** Automated CI, conformance suites, and model-assisted reviews
  do not constitute an external security audit or formal verification. Before making any external
  assurance claim, transaction, freshness, and tenant-isolation contracts require a separately
  commissioned independent review with tracked findings and dispositions. See
  [SECURITY.md](../SECURITY.md) and [SECURITY_MODEL.md](./SECURITY_MODEL.md).

## Verify release content

Keep the installation table in [the installation guide](site/installation.mdx) in sync with
`latestPublished` in the release inventory. Record published versions only. Run `bun run check:docs`
after building the packages. The existing pull request docs job runs the same offline checks.
They compare the table with the inventory and check skill metadata, generated guides and
links from the skills into the docs.

After publishing and promoting the reviewed release to rolebook.dev, run
`bun run verify:release-content` from the checkout that records that release. The command builds the local skills bundle to discover its plugin manifests. It then reads
public endpoints and compares npm's latest versions, the public installation and skills guides, the plugin
manifests, Better Auth entries and the full LLM corpus with that checkout. For the homepage,
installation and Better Auth guides, skills index and each skill guide, it verifies the final
destination, canonical link, main heading and page-specific text. The legacy `/agents` URL can
serve its own page or redirect to `/docs/agents/skills`. A generic homepage returned with HTTP 200
for a guide fails verification. Each failure names its URL. If the site is behind,
check the website's pinned Rolebook revision before changing the recorded versions.
This command never publishes or deploys.
