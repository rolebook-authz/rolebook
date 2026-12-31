# SDK releases through GitHub

Python, Go and Rust SDKs are distributed together through this repository's GitHub Releases.
No PyPI account, crates.io account, registry token or additional publishing service is required.
When the repository is private, consumers need repository read access; when public, releases and
tags are accessible directly without changing SDK import paths.

The SDK package names are `rolebook`; GitHub URLs and the Go module path use
`rolebook-authz/rolebook`.

## Release workflow

`Publish SDKs` is a manual workflow on `main`. Its small entry file calls the local
`./.github/workflows/sdk-release.yml` implementation from the dispatched commit; the source to
package must be the full SHA of a first-parent revision of `main`. Both workflow files must be
merged before the first dispatch. The implementation and its tests live with the SDKs.

1. Choose the release version. This initial workflow releases all three together at a stable `0.x.y`
   version; Python's `pyproject.toml` and Rust's `Cargo.toml` (and lockfile) must agree. Major versions
   require a separate Go module-path/versioning design before this workflow accepts them.
2. Merge the release preparation PR into `main` after its affected CI checks pass. Record the full SHA
   of the resulting commit on `main`. Check it with `git rev-list --first-parent origin/main`.
   The workflow rejects intermediate commits from merged branches, even if they are ancestors of `main`.
3. Run **Actions → Publish SDKs → Run workflow** on `main`, supply the SHA and version, and leave
   `publish` unchecked. This builds and verifies the wheel, source distribution, Go module and Rust
   crate, then uploads the `sdk-release-<run>-<attempt>` artifact for inspection. It creates no tags
   or GitHub release. PR changes to the release machinery exercise the same packaging path.
4. Run it with the same source SHA/version and `publish` checked to create a GitHub release.
   The build job has read-only repository access; the publication job alone gets `contents: write`.
   Both execute on GitHub-hosted `ubuntu-24.04` runners by default (or `vars.CI_RUNNER` if configured).

If only the publish job fails, **Re-run failed jobs** publishes the assets that the package job
already uploaded, so the artifact keeps the attempt number of the package job. If the failed publish
left a draft release, first delete that draft as described below. **Re-run all jobs** builds and
uploads the assets again under the new attempt number. The artifact is kept for 14 days.

The release is `sdk/v0.1.0`, with additional source tags `sdks/python/v0.1.0`, `sdks/go/v0.1.0` and
`sdks/rust/v0.1.0`, all pointing to the same commit. Substitute the chosen version throughout.
The Go directory-prefixed tag is required for its nested module. There are no push-triggered CI
runs and no post-merge duplicate checks. Manual release builds verify the artifacts they ship.

Assets are the Python wheel and source distribution, Rust `.crate` archive, `SHA256SUMS` and
`release.json` (source SHA, version and artifact digests). No monorepo source archive is uploaded
by the workflow; GitHub also provides its normal repository source archives for each release.

Publication checks all existing tags before writing anything, never moves a tag, never overwrites
an existing release, and uploads into a draft before making it visible as a release. If an upload
fails, inspect the retained draft. An operator can delete an **unpublished draft** and rerun the
same commit/version; matching lightweight tags are reused. Do not delete or retag published
versions to repair them: create a new version. A failed publish can leave version tags visible to
repository readers even while its release remains a draft.

SDK releases never become GitHub's `Latest` release. The workflow sends `"make_latest": "false"`
when it creates the draft and when it publishes. The current validator accepts only stable `0.x.y`,
and future `1.0` releases should keep that setting because `Latest` belongs to the
[npm wave releases](../docs/RELEASING.md#github-releases). Before SDK `1.0`, revisit the tag
names: Dependabot matches releases with `/(?:[^0-9\.]|\A)<ver>\z/`, so `sdk/v1.0.0` would also match
an npm package at `1.0.0`.

The automatic `GITHUB_TOKEN` provides publication access; no repository secrets are required.
Organization rules must permit that token to create release tags and releases. No package is
uploaded to PyPI or crates.io, and the workflow does not change repository visibility.

## Rehearse the check before a release

Run the **Docker verification** workflow on `main` with the mode `sdk-rehearsal`. It builds the five
assets from that commit and runs the containers of the check below on them. It does not check a
published release. See
[Run a Docker check on GitHub](../docs/MAINTAINING.md#run-a-docker-check-on-github).

## Check the published release

After the release is visible, run this from an unmodified checkout on a disposable Linux machine with
Docker, with the version you released:

```sh
bun run verify:published -- --only sdks --sdk-version 0.1.0
```

It downloads the five assets without credentials, runs `release.py verify` on them, installs each
client the way the sections below describe and runs three contract checks. Exit code 1 means that a
check failed, 2 that the run was inconclusive and 3 that the version is not published. Only 0 is a
pass. See [Check an SDK release](../docs/MAINTAINING.md#check-an-sdk-release).

## Install Python

`0.1.0` is an example in the sections below. Use a version from the
[SDK releases](https://github.com/rolebook-authz/rolebook/releases?q=sdk%2F). If the list is empty, no
SDK version is published yet.

After a release exists, download the wheel and checksums into a new directory, verify the checksum,
and install the wheel:

```sh
gh release download sdk/v0.1.0 --repo rolebook-authz/rolebook --dir rolebook-sdk-download
cd rolebook-sdk-download
# Linux: sha256sum -c SHA256SUMS; macOS: shasum -a 256 -c SHA256SUMS
python -m pip install ./rolebook-0.1.0-py3-none-any.whl
```

Alternatively, install directly from the tagged GitHub source:

```sh
python -m pip install 'rolebook @ git+https://github.com/rolebook-authz/rolebook.git@sdks/python/v0.1.0#subdirectory=sdks/python'
```

The wheel includes runtime schemas and typing metadata and has no runtime dependencies. Installing
from Git/source requires the build dependencies declared in `pyproject.toml`.

## Install Go

From a consuming Go module, install the subdirectory module tag directly:

```sh
go get github.com/rolebook-authz/rolebook/sdks/go@v0.1.0
```

No local `replace` directive is needed. If consuming from a private fork, configure `GOPRIVATE` and
Git credentials with read access to that fork.

## Install Rust

Use the tagged GitHub source dependency in your `Cargo.toml`:

```toml
[dependencies]
rolebook = { git = "https://github.com/rolebook-authz/rolebook.git", tag = "sdks/rust/v0.1.0" }
```

Cargo discovers the crate in the monorepo; commit the consumer's `Cargo.lock` to pin its resolved
SHA. The `.crate` release asset is also a verified source archive for vendoring, not a crates.io
listing. This SDK currently requires Rust 1.96 or later.

## Source references

- [GitHub manual workflow dispatch](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)
- [GitHub release API and `make_latest`](https://docs.github.com/en/rest/releases/releases#create-a-release)
- [Dependabot release matching](https://github.com/dependabot/dependabot-core/blob/main/common/lib/dependabot/metadata_finders/base/release_finder.rb)
- [Go private modules](https://go.dev/ref/mod#private-modules)
- [Go module repository tags](https://go.dev/doc/modules/managing-source)
- [pip Git dependencies and subdirectories](https://pip.pypa.io/en/stable/topics/vcs-support/)
- [Cargo Git dependencies](https://doc.rust-lang.org/cargo/reference/specifying-dependencies.html#specifying-dependencies-from-git-repositories)
