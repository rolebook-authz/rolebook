# Releasing

Public packages use independent versions. `@rolebook/core` stays on 4.x. Every other public package
stays on its own 0.x line. A shared compatibility release is one reviewed plan with a changeset
for each package that has to move. It is not a forced shared version. `fixed` and `linked` in
[`.changeset/config.json`](../.changeset/config.json) are empty.

Nothing here publishes to npm automatically. See [Publication](#publication) for the publication
gate and provenance requirement. [`.github/ci/release-inventory.json`](../.github/ci/release-inventory.json)
records the selected version of each public package.

## Versions

A patch is a compatible fix. A breaking change in a 0.x package is a **minor** changeset.
Release preparation rejects a major changeset on a 0.x package, because Changesets would publish
1.0.0. Core may use a major changeset.

Peer ranges of `@rolebook/*` packages, `@rolebook/core` included, have to include the version in the same plan. A
dependency-only patch must not rewrite a peer range. When a 0.x minor would leave a dependent's
range behind, that dependent needs its own minor changeset in the plan. `workspace:*` stays in
source. The packed tarball carries a semver range.

An initial publication uses the version already selected in the manifest and must not be combined
with a pending version-bump changeset for the same package. Check `bun run release:status` first;
when the package has no pending bump, record the initial publication with:

```bash
bun run changeset -- --package @rolebook/core --type none --initial --summary "Publish the selected 4.0.0"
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

The default branch is `main`. Once an initial publication has been recorded, `changeset status`
against the pull request's base SHA becomes a blocking check, and an empty changeset records
docs-only work. That check is not enabled yet.

## Publication

Public npm publication requires a configured OIDC trusted-publisher workflow with
`publishConfig.provenance: true` against the public `rolebook-authz/rolebook` repository. Nothing in
this document authorizes bypassing provenance.

There is no publish workflow in this repository yet. npm attaches a provenance statement only when
`npm publish` runs on a supported GitHub-hosted CI runner (not a self-hosted runner) with an OIDC
identity token against a public source repository. A hand publication from a maintainer machine
cannot satisfy `publishConfig.provenance: true`.

Once the source repository is public and a supported OIDC CI publish workflow is configured, execute
a reviewed release plan as follows:

1. Confirm the npm org and the OIDC trusted-publisher configuration outside this repository. The
   prepare workflow has `contents: read` and no registry token.
2. Publish in dependency order through the provenance-capable CI workflow. `artifacts` in
   `release-plan.json` lists the tarballs in the order `release:prepare` built them, dependencies
   first.
3. Publish each packed tarball with access public and provenance enabled. Do not publish
   `packages/core` or any other staging directory. The patch uses the original directories.
4. Check `npm view <name> version` against `release-plan.json`.
5. Tag the reviewed commit only after those versions match. Tags are not created by
   `release:prepare`.

`.github/workflows/release-prepare.yml` runs the same command on demand and uploads the patch,
the plan, and the digests.

## Support, compatibility, and deprecation

- **Supported runtimes and databases.** Runtime and driver floors live in
  [RUNTIME_SUPPORT.md](./RUNTIME_SUPPORT.md) and [MAINTAINING.md](./MAINTAINING.md) (Node.js 24 LTS
  floor for npm packages, Bun 1.4.3 pinned for repository development and CI, PostgreSQL 18 for
  conformance suites, and SQLite or local libSQL `file:` databases for SQLite adapters; see
  [`packages/sharing-sqlite/package.json`](../packages/sharing-sqlite/package.json) for the
  supported `@libsql/client` range, `>=0.17.0 <0.18.0`).
- **Versioning and deprecation.** `@rolebook/core` follows semantic versioning on 4.x: breaking
  changes require a major release, and deprecations are documented in release notes for at least one
  minor release before removal. Companion 0.x packages use minor releases for breaking changes and
  patch releases for compatible fixes. Patch releases never introduce intentional breaking changes.
- **Maintainer roles and support commitments.** Amakinto owns release preparation, private security
  triage, and independent assurance sponsorship for this repository. Fixes and security reports are
  evaluated against the default branch on a best-effort basis; this repository does not promise a
  fixed response or remediation SLA.
- **Artifact integrity and provenance.** `release:prepare` records tarball SHA-256 digests and a
  `release-plan.json` for maintainer review. Every public manifest requires
  `publishConfig.provenance: true`. Public npm publication remains held until the source repository
  is public and a supported OIDC CI publish workflow is configured.
- **Independent assurance boundary.** Automated CI, conformance suites, and model-assisted reviews
  do not constitute an external security audit or formal verification. Before making any external
  assurance claim, transaction, freshness, and tenant-isolation contracts require a separately
  commissioned independent review with tracked findings and dispositions. See
  [SECURITY.md](../SECURITY.md) and [SECURITY_MODEL.md](./SECURITY_MODEL.md).
