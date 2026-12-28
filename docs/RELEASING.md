# Releasing

Public packages use independent semantic versions. A shared compatibility release is
one reviewed plan with a changeset for each package that has to move. Versions may differ between packages. `fixed` and `linked` in [`.changeset/config.json`](../.changeset/config.json) are empty.

Publishing starts with an explicit maintainer command and requires approval in GitHub.
See [Publication](#publication) for the gate and provenance requirement. [`.github/ci/release-inventory.json`](../.github/ci/release-inventory.json)
records the selected version of each public package.

## Coordinate a release

Use the maintainer command from a reviewed checkout with Bun 1.4.3, Node 24, npm 11.17.0,
Git, GitHub CLI and unzip. Authenticate GitHub CLI for the source, skills and website
repositories. Creating the [GitHub Release](#github-releases) needs a fine-grained token with
**Contents: Read and write** on the source repository, or a classic token with the `repo` scope.
Keep npm tokens out of the environment. The command needs enough space for
temporary source and website installs and the Chromium headless shell. It uses disposable clones and leaves the working tree alone.

1. Run `bun run release:orchestrate plan`. This reads local changesets and checks published versions
   against npm. A registry mismatch can indicate an interrupted release. Reconcile it before starting
   another one. If there are no pending releases, skip npm.
2. Review the merged source, migration guidance, package ranges, skill requirements and marketing
   claims. Prepare new installation rows with `unpublished` in the version column. Bump the bundle
   version in `skills/manifest.json` and update the skills guide when shipped guidance changes.
   Marketing copy and new API examples still need an author and review.

   Run `bun run verify:docs` to check the [root README](../README.md) before promotion.
   This also runs in release preparation and on README pull requests. The quick start compiles
   against the built package without helper declarations. The check compares README pins
   with the release inventory and validates SQLite minimums in the installation guide
   against the CLI recipes and the SQLite major against the skills manifest.
   Before packaging, the planner also checks the archived README against the proposed
   package versions. Use version-neutral commands for packages about to change.
   The docs check covers the quick start, repository commands, local links and guide anchors
   without executing commands from Markdown or relying on third-party websites. Keep links
   version-neutral when they point to the current release. Review compatibility claims and
   changes to examples alongside the package changes.
3. For npm, run `bun run release:orchestrate publish <full-main-sha>`. A breaking release also
   requires `--major`. This command performs local checks, prepares the release in isolation,
   tests a strict install, performs a dry run, runs the changeset and release-content checks on the
   release record it would propose, and requests the protected publish workflow. Wait for
   **Verified and cached release artifact** in the terminal before approving **Release**. GitHub may show its approval button sooner.
   Review the package list, patch and hashes at the link the command prints after scanning
   the GitHub build. Keep the command running. It never approves an environment or a review.
4. For a documentation-only promotion, use `bun run release:orchestrate docs <full-main-sha>`.
   This is an explicit production promotion. It skips npm and refuses pending package releases
   and changes to runtime code or the inventory since the previous pin.

The command verifies the workflow identity, approval history, artifact digest and package list.
For each tarball it checks the registry version, integrity and the provenance statement's
source, run and subject digest. This compares attestations without independently verifying
their signatures. Only then can it apply the release patch and update the inventory and
installation table. A CLI release also updates both versions in `packages/cli/server.json`. It
proposes signed-off commits through pull requests in dependency order.

- The source PR records the release and deletes the changesets it consumed. For Core version changes
  it updates only the version in the decision-contract manifest and checks the full corpus. Review any source digest or expectation
  changes separately before publishing. The npm tag names the workflow source, with the date and
  short commit ID to distinguish releases on the same day.
- The skills check installs the published ranges and builds a receipt. A changed bundle gets a PR
  and a version tag on the verified merge. An identical bundle needs no PR.
- The website builds against the exact release record. A clean project installs the recorded
  npm packages together with strict peer checks and runs the homepage and audit examples.
  The check verifies the integration names and entry points advertised on the homepage.
- The coordinator installs the website's pinned Playwright Chromium headless shell and runs
  the desktop and mobile suite on the default build. It checks product links, installation
  commands and displayed samples again with the optional navigation disabled. Finish each
  browser run before rebuilding, since a build replaces the files served to the browser.
- Only then does the coordinator propose the website revision pin. After deployment, it checks
  discovery, navigation, product guides, installation instructions and the source revision on
  rolebook.dev. It compares live Markdown and LLM files to the build and runs
  `bun run verify:release-content`. A failed live check leaves the previous verification record
  in place. Correct the deployment and resume the original candidate before announcing it.
- After the live checks pass and the verification record is saved, an npm promotion publishes one
  [GitHub Release](#github-releases) for the wave. A documentation-only promotion never does.

Generated PRs use the repository's review requirements. The command checks the proposed tree,
base and head, unresolved review discussions and, for the source PR, that every result of each
required check passes. It waits up to 135 minutes for review and checks, and refuses a PR with
auto-merge enabled. It merges with an exact head match, or through the
[merge queue](#promote-through-the-merge-queue) when source `main` requires one. Stop concurrent
merges during promotion. A completed PR can be replayed after unrelated merges if
the release data remains unchanged. If a pending PR's base moves, a new tag would need to be
created on a moved branch, or someone edits a generated PR, reconcile by hand. The coordinator
does not rebase an approved release onto unreviewed content.

Before a pin PR exists for the current record, the command proposes it from the current website
`main` if that commit descends from the candidate's last merged pin PR, or from the website commit
saved at the start, and leaves `rolebook-source.json` unchanged. Otherwise it stops. It saves
that base with its record before proposing, and an open or merged pin PR, or a pushed pin branch,
keeps it. The command also saves each merged pin PR and each merged skills PR. A later skills
version for the same candidate is proposed from the saved skills merge after tagging that merge
with its own version, so skills `main` must still be there.

### Promote through the merge queue

The command detects at the start whether source `main` has a merge queue and saves the answer as
`mergeMode` in `candidate.json`. Without a queue it merges the release record directly, and this
section does not apply. A candidate file without the field also merges directly. The skills and
website PRs always merge directly, and the command refuses to start if either repository has a queue
or cannot be read.

With a queue, the release record still has to land directly on the candidate commit, and nothing else
may land until the promotion ends. The repository variable `MERGE_QUEUE_HOLD` protects that:

| Value | Meaning |
| --- | --- |
| `open` | Any pull request may go through the queue. |
| `all` | Nothing may. |
| `record:<base>:<head>` | Only the commit `<head>`, directly on `<base>`, may. |

Only the person running the release sets and clears the variable. The command reads it and never changes it. The
hold prevents accidents. Anyone with write access can change it, so it is not a security boundary.

1. Agree who runs the release. Record the candidate, the start time and a contact. Stop
   other merges and rule changes in the source, skills and website repositories.
2. Run `gh variable set MERGE_QUEUE_HOLD --body all -R rolebook-authz/rolebook` and disable auto-merge
   on every pull request that has it.
3. Wait for the queue to empty, then take the tip of `main` as the candidate.
4. Run `plan`, then `publish <sha>` or `docs <sha>`. The command refuses to start unless the hold is
   `all`, the queue is empty and the queue's rules are usable: merge method `MERGE`, grouping
   `ALLGREEN`, both required checks, a check timeout of at most 120 minutes and, for `publish`, a
   build concurrency of at least 1.
5. Before approving **Release**, check again that the hold is `all`, the queue is empty and `main` is
   still the candidate.
6. For `publish`, the command prints the record's head and the exact `gh variable set` command that
   authorizes it. Review the record, then run that command. It can run while the PR's checks are still
   pending. The command queues the record once its checks pass. Leave the value in place until the end.
7. The command ends with a reminder that depends on the hold. Set it to `open` when told to, and
   announce that merging is open again. After `publish`, it says so only for the exact value from
   step 6. After `docs`, it says so only for `all`. Leave any other `record:` value alone.

If the command stops at any point, keep the hold, fix the cause and resume.

The command submits the record to the queue once and follows it for up to 135 minutes. It checks
that the entry is first, builds on the candidate and has the reviewed content, again for every new
commit GitHub creates for it. It removes an entry that would land anything else. It adopts a record that is
already queued, for example after an interruption, only under the conditions for queueing it. Another
queued pull request or a changed hold is reported while it waits, and blocks the npm tag until it is
resolved.

| Message | What to do |
| --- | --- |
| `Cannot tell how … merges` | The branch rules and the queue disagree or could not be read completely. Check the ruleset and the token's access. |
| `… no longer merges in … mode` | The queue was turned on or off after the promotion started. Restore the original setting, then resume. A record that already merged does not need this. |
| `Auto-merge is enabled` | Run `gh pr merge --disable-auto <url>` and resume. |
| `Cannot queue` or `Cannot adopt` | Fix the named condition and resume. An entry that was not adopted may still merge. |
| `Queue state unknown`, `Queue outcome unknown` or `Still queued` | The record may still merge. Keep the hold and resume. The command continues from what GitHub reports. |
| `queued but not building` | Check that the build concurrency is at least 1 and that runners are available. Then resume. |
| `The merge queue removed` | The reason comes from GitHub. For `failed_checks`, open the failed merge group run. Fix the cause and resume, which queues the record again. |
| `Removed … from the merge queue` | The entry would have landed something else. Remove whatever was queued with it, confirm that `main` is still the candidate and resume. |
| `Remove … from the merge queue now` | The command could not confirm its own removal. Remove the pull request by hand at once and keep the hold. |
| `The queued promotion PR changed` | Someone edited the PR. Remove it from the queue by hand, keep the hold and review the change. |
| `The release tag is not created yet` | Do what the message lists, then resume. |
| `This hold belongs to another promotion` | Leave the variable alone. |

These fine-grained token permissions are **expected** to be enough. They have not been confirmed. A
broader token that works does not show which ones are needed.

- Source repository: Contents, Pull requests, Merge queues and Actions, read and write. Variables,
  read. The person running the release also needs Variables, write.
- Skills and website repositories: Contents and Pull requests, read and write. Commit statuses, read,
  on the website.

#### Moved base after publication

If source `main` moves after npm published but before the release record landed on it, the record can
no longer land on the published commit. The command stops with `main moved`. Keep the hold and first
check whether the record itself landed: its PR is merged, and its merge commit has the candidate and
the record's head as parents. If it did, run `resume`, which verifies the merge and continues. If it did
not land, `resume` cannot continue. Reconcile by hand:

1. Remove the record from the merge queue if it is still queued.
2. Review what landed. Confirm that npm serves the packages of the candidate commit.
3. Create the npm tag on the candidate commit, as in step 5 of
   [Manual npm publication](#manual-npm-publication).
4. Bring the record's version, changelog, inventory and installation table changes to the current
   `main` in a new reviewed pull request, then finish the skills and website updates by hand.

If the record landed but `main` moved past it before the npm tag existed, review what landed, create
the tag as in step 3 and resume.

Never publish the packages again and never rebase the generated PR. If the `active` directory was left
behind by a killed process, see [Recovery](#recovery).

### GitHub Releases

Each npm wave gets one GitHub Release on its existing `npm-<date>-<short commit>` tag, titled
`Rolebook npm packages <date>`. The body lists every package with its previous and new version,
then the notes from the changesets at the source commit, breaking changes first. It links each
changelog at the release record, both commits and the publish workflow run. Standalone
`Docs unchanged:` and `Skills unchanged:` lines are left out. Put scoped package names in backticks
in changeset prose so GitHub does not treat them as mentions. Notes that would push the body over
100,000 characters are replaced by the table and links alone.

- **Wave releases own `Latest`.** SDK releases never take it. If a newer wave already holds
  `Latest`, a late resume publishes the older wave without it.
- **No bare `vX.Y.Z` tags or titles.** Packages have independent versions, and Dependabot matches
  a version at the end of a release's tag or title to any package in the repository.
- **Stable versions only.** The command refuses invalid and prerelease versions before dispatch.
  Stable `0.x` versions are allowed.
- **No assets, by design.** npm serves the packages with provenance. The repository uses
  [immutable releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases),
  so a published release locks its tag and assets, and the tag name cannot be reused after the
  release is deleted. The title and notes stay editable. The command warns if they differ and
  leaves them alone.

The command renders and scans the release before dispatch. Before creating it, the command checks
that the remote annotated tag (`refs/tags/<tag>^{}`) still names the source commit and that no draft
uses the tag. It submits the release once. If the result is unclear, it reads the releases back once.

Before publishing, it saves the finished release as `github-release.json` in the candidate
directory and removes the file once GitHub confirms the release. If publication fails, fix the
cause and run `resume`. With that file present, `resume` only completes the GitHub Release, even
if newer commits have landed on any `main` branch. Delete an unexpected draft by hand first.

To publish by hand, check the saved text and verify that the remote annotated tag
(`refs/tags/<tag>^{}`) exists and equals the saved `sha` before running `gh release create`.
`--verify-tag` only checks that a tag ref exists, so a lightweight tag would be permanently locked by
immutable releases and rejected by `resume`. Stop if the tag is missing, lightweight, or points
elsewhere. Use `--latest=false` instead of `--latest` if a newer wave is already published. Then
run `resume` to confirm the release and clear the file.

```sh
tag="$(jq -er .tag github-release.json)" &&
  sha="$(jq -er .sha github-release.json)" &&
  test "$(git ls-remote https://github.com/rolebook-authz/rolebook.git "refs/tags/${tag}^{}")" = "$(printf '%s\trefs/tags/%s^{}' "$sha" "$tag")" &&
  jq -er .body github-release.json | gh release create "$tag" \
    -R rolebook-authz/rolebook --verify-tag --latest \
    --title "$(jq -er .title github-release.json)" --notes-file -
```

`bun run release:audit` does not check GitHub Releases, so the daily job needs no credentials.

### Recovery

Run `bun run release:orchestrate resume <original-sha>` after an interruption. If the workflow ID
was lost, resume looks for a unique matching live run. With multiple results, inspect Actions
and append the original numeric run ID once. No match stops recovery. If dispatch never happened,
verify there is no matching, pending or running workflow, no cached artifact and no publication
on npm. Only then move the candidate directory aside for diagnosis and start a fresh reviewed
promotion. A wrong-commit run must have failed before publication. Never dispatch a replacement
for a partially published release. Fix the cause and rerun failed jobs in the original run. An already published version
must match the original integrity. A mismatch needs investigation and potentially a corrective
release. Never retag or roll back automatically.

The private local directory `~/.local/state/rolebook-releases` holds the candidate, workflow ID,
website and skills bases and merges, verified archive and digest, any unpublished GitHub Release and last successful site fingerprint. Preserve these files.
GitHub retains the archive for seven days. If both copies are gone, reconcile manually.
The `active` directory prevents simultaneous promotion on the same machine. If a process was
killed, confirm it exited before removing the empty lock directory. A timeout is resumable.

Read-only GitHub, Git, npm registry, and live audit requests automatically retry a bounded number
of times on recognized transient transport errors, timeouts, and HTTP 500/502/503/504 responses
(and on HTTP 429 only when `Retry-After` is a valid delay-seconds or IMF-fixdate value at most 30
seconds away; missing, invalid, excessive, or exhausted 429 responses fail closed immediately).
Mutating commands (`gh workflow run`, `gh pr create`, `gh pr merge`, merge queue changes, `gh release create`,
`git commit`, `git tag`, `git push`, and npm publication) never auto-retry. Immediately after a new dispatch, the command
waits up to 60 seconds for the returned workflow run ID to become visible; if `resume` reports no
matching dispatch right after dispatch, wait briefly and retry `resume` before archiving.
GitHub CLI rate-limit responses fail immediately without short retries so the maintainer can wait
for the reset window and run `resume`. After `gh pr merge` succeeds, the command confirms the merged
state by polling read-only for up to three minutes. After a transient transport error or an ambiguous
server error, it polls for up to 60 seconds. It never submits a second merge, and stops if the pull
request was queued or set to auto-merge instead. A definite `enqueuePullRequest` refusal stops
immediately without polling. After `enqueuePullRequest` succeeds or returns an ambiguous error or
cut-off response, or after `dequeuePullRequest` returns any answer or error, it reads the outcome
for up to 60 seconds and never submits again. A record
that is queued by then is followed as described above. A rate limit ends these reads at once. If the
outcome is still unclear, the record may still merge: keep the hold, wait for the limit to reset if
there was one, and run `resume`. The final `verified.json` baseline is replaced atomically only after
live checks and repository guards succeed.

#### Moved release bases

Resume refuses a base it cannot verify. Fix the cause, then resume again.

- **Pin PR open while website `main` moved.** Resume reports that website `main` moved, or
  `Review required` once the PR is closed. It will not rebase the PR, and a hand merge fails the
  content check. Close the PR. Merge a reviewed source commit that changes no runtime
  code, changesets or inventory, such as a documentation fix. Resume then proposes a new pin
  branch from the current website `main`.
- **Pin branch without a PR.** A pushed `release/docs-<record>` branch keeps the base saved
  with it. If resume reports that website `main` moved, confirm no PR uses the branch, delete it
  and resume.
- **Merge not saved.** If the process stopped right after a pin or skills PR merged, resuming
  with the same record or skills version saves the merge. After the record or skills version
  changes, resume stops. Edit `candidate.json` in the state directory only after you verify the
  following on GitHub:
  1. The merged PR is the unique PR from `rolebook-authz:release/docs-<earlier record>` for a pin
     or from `rolebook-authz:release/v<version>` for skills, where `<version>` is the one in
     `.plugin/plugin.json` on skills `main`. Its base must be `main`.
  2. Its title and body match what the command writes: `Promote Rolebook documentation <first 12
     characters of the record>` or `Release Rolebook skills v<version>`. A skills body names a
     source commit, which must be an ancestor of current source `main`.
  3. Its head commit has one parent. For skills, that is `skillsBase`, or `bundle` if it is not
     set. For a pin, it is `siteMerge`, or `site` if it is not set, or a later commit on website
     `main` that descends from it with the same `rolebook-source.json`.
  4. The merge commit's tree equals the head commit's tree. For skills, the merge commit is
     skills `main`. For a pin, it is website `main` or an ancestor of it, and the pin in
     `rolebook-source.json` has not changed since.
  5. The content is what the command would have proposed. Matching trees in step 4 only show a
     clean merge. For a pin, the head commit changes only `ref` in `rolebook-source.json`, to the
     full earlier record SHA. For skills, rebuild the bundle and compare it as shown below.
  6. Then set `siteMerge` or `skillsBase` to the full merge commit SHA, keep the other fields
     and resume. If any check fails, reconcile by hand.

To rebuild a skills bundle, use two new clones. Check out the source commit named in the PR body
in `source` and the parent from step 3 in `rolebook-skills`. Then run this from `source`:

```sh
bun ci && bun run build && bun run build:packages &&
  bun run --cwd skills release-check &&
  bun skills/scripts/publish.ts ../rolebook-skills &&
  git -C ../rolebook-skills add -A &&
  git -C ../rolebook-skills write-tree
git -C ../rolebook-skills rev-parse '<merge-commit>^{tree}'
```

Both tree IDs must be identical. Ignore the commit and tag commands that `publish.ts` prints.

### Public content and daily checks

Keep private rules outside Git. Set `ROLEBOOK_PUBLIC_CHECK` to an absolute executable path
or install it at `~/.local/bin/rolebook-public-check`. The checker reads UTF-8 on stdin and
must exit nonzero on a violation. Mode `pr` checks outgoing refs, commit metadata, titles
and descriptions. Mode `surface` checks diffs, generated pages and public text, including
case-insensitive private names, links and ticket identifiers. Missing checks block promotion.
Never include the private patterns or matching strings in a public failure report.

Run `bun run release:audit` for the live, read-only consistency check. On the maintainer Mac,
`bash scripts/release/install-audit.sh` installs a self-contained snapshot for the current
user, runs it once and schedules it at 09:15 local time. Reinstall after changing the checker
code. The job uses the default checker path, no GitHub credentials and no package install.
Use an absolute interpreter path for the checker. The job only has `/usr/bin:/bin` on PATH.
It sends a local notification on failure or recovery. Inspect `audit-status.json` and
`audit.log` in the state directory. Use `bash scripts/release/install-audit.sh --remove`
to stop it. No scheduled job publishes or repairs anything.

### Check the published packages

After the release record merges, run `bun run verify:published -- --only npm` on a disposable Linux
machine with Docker. It verifies the signed provenance of every recorded release and the registry
signature of every locked dependency, then runs the README quick start against the package that npm
serves. Exit code 1 means that a published package failed a check. Exit code 2 means that the run was
inconclusive, so it is not a pass. See [Published package check](./MAINTAINING.md#published-package-check).

Without such a machine, run the **Docker verification** workflow on `main` with the mode `npm`. Start a
new run after each release record merges, because a re-run keeps the old commit. See
[Run a Docker check on GitHub](./MAINTAINING.md#run-a-docker-check-on-github).

SDK releases have their own version and are checked with `--only sdks --sdk-version <version>`, as
[SDK releases](../sdks/RELEASING.md#check-the-published-release) explains.

### Pull request coverage

The existing PR changeset check also checks runtime source changes for documentation and
skills updates. For an unaffected surface, include a specific rationale on its own line in
the changeset. For example, `Docs unchanged: the existing example already covers this error`
and `Skills unchanged: setup and troubleshooting steps are identical`. Use a public explanation,
since changeset text may appear in changelogs. Tests and internal tooling alone are exempt.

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

If a local branch contains work that must follow a pending release, an empty changeset
whose summary starts with `defer:` records the prerequisite. `release:status` lists the
proposed versions and reports the reason in `refused`. Because preparation consumes all
changesets together, `release:prepare` stops before building any artifacts from that branch.
The publish workflow accepts only the current `main` commit. A deferral on `main` blocks the
entire npm plan and documentation promotion, including unrelated changes.

To lift a deferral, edit its file in place. Remove the `defer:` prefix, which leaves an empty note for
the next release to consume, or name the packages to release. Do not delete the file: the changeset
check refuses that outside a release.

The initial query release includes the full query stack. Publish Core 1.1.0 with
`@rolebook/core/query-analysis`, then query-testkit 1.0.0 and query-postgres 1.0.0.
The PostgreSQL package includes checked and database lists, typed selects, aggregates and both
relationship forms in its first public version. There is no separate checked-only release.
The testkit remains compatible with Core 1.0.0. Verify the initial package names and trusted
publishers before dispatching the workflow.

When the query package requires a newer Core than the checkout records, packed consumer CI
uses the explicit Core changeset to version a temporary copy of the Core tarball. It still checks
ordinary npm peer resolution. This test leaves the source versions and release artifacts alone.

## Commands

```bash
bun run changeset -- --package @rolebook/sharing --type patch --summary "What changed"
bun run release:status
bun run release:prepare -- --out release-prep
```

`release:status` prints the intended releases. `release:prepare` versions an isolated copy,
checks `bun.lock` with `check-manifest-lock.ts`, builds, packs, and writes `release.patch`,
`release-plan.json`, and tarball digests under `--out`. It clears `--out` first, so it refuses
any non-empty folder that contains anything other than the generated artifacts of a valid earlier
release plan: `release-plan.json`, and the `release.patch` and `tarballs/*.tgz` files whose digests
it records. It checks the folder again after `verify:docs` and removes only those files. Remove a
folder left by a failed run yourself.
`--out` also refuses a symbolic link, a file, and `.git` or anything inside it. It builds Core and every workspace the
released packages depend on, released or not, in dependency order inside the copy, using the same
task graph as `bun run workspaces`. For a SQLite major release, the artifact list moves the
adapter behind consecutive companions that widen their SQLite peer range and still accept
the previous adapter version. This lets users install those companions before upgrading
SQLite. The CLI goes last so that the packages
its recipes install, including optional integrations, can be verified before the CLI becomes
`latest`. Before uploading the CLI, the publisher checks the integrity and `latest` tag
of the preceding packages through npm, including those skipped on resume. A failed
verification stops the upload. Wait for verification of the full set before announcements, deprecations, skills
promotion or site updates. Workspace packages resolve to the copy, so no build reads the
checkout's own `dist`. Third-party modules come from the checkout's install, so run `bun ci`
first. Each new changelog section names its updated dependencies once, under one heading written by
[`.changeset/changelog.ts`](../.changeset/changelog.ts). Earlier sections stay as they were
published. The command does not commit, tag, push, or
publish. Discard that directory to roll back before publication. A version that has been
published cannot be overwritten. Ship a corrective release instead.

The default branch is `main`. On pull requests and merge groups, the blocking `Check changesets` job
in `.github/workflows/ci.yml` (`bun run changeset:check -- --base <base-sha>`) validates every
changeset through the release planner. When published `@rolebook/*` package files change, the added
and edited changesets have to name each changed package. Docs-only, test-only, CI, SDK, and
Dependabot pull requests that do not touch published package files pass without a changeset.

- **No release.** A new empty changeset (`bun run changeset -- --empty --summary "..."`) records that
  the whole change releases nothing. `--type none` records it for one package. The release plan skips
  a `none` entry unless its summary starts with `initial:`.
- **Withdraw or replace.** Edit a pending changeset in place. Emptying it covers only the packages it
  named before the change. Editing one that was already empty covers none.
- **Delete.** Only a release record deletes changesets. Each package a deleted changeset bumps needs at
  least that bump in the same change, and an `initial:` note needs its first publication. Both count
  only with the new version recorded as published in the release inventory.
  An empty changeset, or one with only `none` entries, can be deleted with any release.

The job also adds **Pending package releases** to its summary on the workflow run page. The table
comes from the release planner and combines every pending changeset, so a version can include bumps
that are already on `main`. For each package it shows the old and new version, the bump, whether the
release is initial, explicit or derived from a dependency, and the dependency and peer ranges that
change. It also lists `defer:` notes, which block release preparation. The table is only advice for
reviewers: the check passes or fails without it.

## Publication

Public npm publication requires a configured OIDC trusted-publisher workflow with
`publishConfig.provenance: true` against the public `rolebook-authz/rolebook` repository. Nothing in
this document authorizes bypassing provenance.

`.github/workflows/npm-publish.yml` is the manual, tokenless OIDC publish workflow. It runs on
GitHub-hosted `ubuntu-24.04` runners (never self-hosted runners), prepares tarballs in a read-only
`prepare` job, and publishes from the protected `Release` GitHub Environment (`main` branch only,
required reviewer approval, `id-token: write`, and no npm auth tokens). A hand publication from a
maintainer machine cannot satisfy `publishConfig.provenance: true`.

After a successful npm publication, the workflow requests an asynchronous
[Context7 refresh](https://context7.com/docs/api-reference/refresh/refresh-a-library)
for [Rolebook](https://context7.com/rolebook-authz/rolebook). Register the public repository first
and set the optional `CONTEXT7_API_KEY` secret in the `Release` environment. Use a dedicated key
with permission to refresh this library. Dry runs skip this step. A missing key or failed refresh
does not invalidate a release. Retry indexing from Context7 without republishing packages.

The root `context7.json` selects the guides, architecture and security model, skill sources and
sharing example. Check the indexed results for a scoped permission check and a sharing example
after processing finishes. Context7 indexes the default branch, which can advance past the release.

### Publish the MCP Registry listing

The release record of the coordinated command sets both versions in `packages/cli/server.json` to the
published `@rolebook/cli` version. After a [manual publication](#manual-npm-publication), set them in
the pull request that updates the inventory. The docs check refuses a listing that differs from it.

After the record merges, check that the published package's `mcpName` matches the listing, and test
the installed `rolebook mcp` command against a local Sharing server.

Then run **Publish MCP Registry listing** on `main` with the full reviewed merge SHA.
The [workflow](../.github/workflows/mcp-publish.yml) runs on GitHub-hosted Ubuntu 24.04
with a pinned Linux x64 publisher. It checks the listing against npm, validates it
and uses [GitHub OIDC](https://modelcontextprotocol.io/registry/github-actions)
to submit only the metadata. Check the version and stdio command in the
[registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.rolebook-authz%2Frolebook/versions/latest).
The npm release command does not submit this listing.

### Manual npm publication

The [coordinated command](#coordinate-a-release) uses a local dry run before dispatching
the protected workflow once. For a manual release without the coordinator, use the following
procedure. Never mix manual dispatches with an active coordinated release.

1. Confirm the `@rolebook` npm org and per-package OIDC trusted-publisher configuration for
   `rolebook-authz/rolebook` (`npm-publish.yml`, environment `Release`).
2. Dispatch `.github/workflows/npm-publish.yml` on `main` with `expected_sha` set to the reviewed
   commit SHA and `dry_run: true` first to verify digests, manifests, and dry-run packing.
3. Dispatch `.github/workflows/npm-publish.yml` with `dry_run: false` and approve the `Release`
   environment gate. `.github/scripts/npm-publish.ts` verifies `sourceCommit`, `patchSha256`, every
   tarball SHA-256, and every packed manifest before publishing each `.tgz` in `artifacts`
   dependency order with `--access public --provenance --ignore-scripts`. It also applies the
   [checks for the AI packages](#ai-packages).
4. Confirm each package’s `dist-tags.latest` matches its planned version. Verify the original
   tarball’s SHA-256 against `release-plan.json`, then compute its SHA-512 SRI and compare it with
   `npm view <name>@<version> dist.integrity`. If a version is still missing or its `latest` tag has not updated,
   the verifier repeats registry reads for pending packages only. It makes up to 11 checks with
   increasing delays capped at one minute (up to 7 minutes 15 seconds of scheduled waiting
   per verification phase: before each AI package and the CLI, and after the batch). All registry
   reads and waits up to the last upload share a budget of 15 minutes, because the job stops after 30 minutes and also
   has to upload. The budget includes the checks before the first upload and the reads for versions that a rerun skips.
   Each read is stopped when the budget ends, and nothing more is uploaded. The final check of all packages gets another
   8 minutes, plus what is left of the 15, so slow earlier checks cannot take its time. The log names each phase, its
   packages, the checks made and the time spent and left. An upload does not count and is never cut off. A package that was verified
   before one upload is not checked again until the final phase, which checks all of them. A visible version with a different integrity hash fails immediately. After a visibility
   timeout, wait until npm shows the uploaded versions, then rerun the failed job to verify the original artifacts. The job skips versions already
   published with matching integrity.
5. Create an annotated tag on the reviewed commit only after those versions match. Tags are not
   created by `release:prepare` or `npm-publish.yml`. Name the tag
   `npm-<date>-<first 12 characters of the commit>`, create it with
   `git tag -a <tag> <full-sha> -m "Rolebook <tag>"`, push it, and verify that
   `git ls-remote origin "refs/tags/<tag>^{}"` returns `<full-sha>` before creating the
   [GitHub Release](#github-releases). Stop if `refs/tags/<tag>^{}` is missing or differs:
   `gh release create --verify-tag` does not reject lightweight tags, and immutable releases
   permanently lock the tag. Then create the release with `gh release create --verify-tag --latest`,
   or `--latest=false` if a newer wave is already published.

`.github/workflows/release-prepare.yml` runs `release:prepare` alone on demand and uploads the
patch, the plan, and the digests without publishing.

#### AI packages

`@rolebook/vercel-ai-sdk`, `@rolebook/tanstack-ai` and `@rolebook/mcp` need `@rolebook/ai`, which needs
Core, Guardrails and Sharing. The publisher refuses to make one available before the packages it needs:

- **Before the first upload, also in a dry run.** Each Rolebook package that an AI package requires must be
  earlier in the same release, or already on npm with a `latest` version in the required range. A name that
  has only a prerelease placeholder does not count. So the first release needs `@rolebook/ai` ahead of
  the three others, and a later release can hold one of them alone.
- **Before each AI upload.** The packages it needs from the same release must be visible on npm with the
  prepared integrity and as `latest`, also when a resumed run skipped their upload.

If the check fails before the first upload, nothing was published. If a run stops later, rerun the failed job.

To take the packages back before publication, revert the source change, but keep its changesets.
Empty the ones it added, and restore the text of the ones it edited. The changeset check refuses a deletion.
After publication, ship a corrective release.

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

### One-time deprecation notice exception for `@rolebook/sharing-sqlite` 2.0.0

The removal of two call forms in 2.0.0 was approved on 19 December 2026
without the usual minor release of advance deprecation notice. The exception covers only
the forms that accept an existing connection or client.

- With `createBunSqliteExecutor(database)`, an application write could join a Rolebook
  transaction and disappear on rollback even after the application saw it succeed.
- With `createLibsqlExecutor(client)`, a Rolebook query could roll back a transaction
  the application had already opened on the same client.

Keeping these forms for another minor release would prolong the risk of lost writes,
including access revocations. The [migration guide](site/sharing-sqlite/index.mdx#moving-from-a-shared-connection)
explains how to give Rolebook its own connection and reconcile existing access.

The major-version requirement and all other release rules still apply. Publication
requires separate approval.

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
