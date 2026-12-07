---
name: rolebook-operate-sharing
description: "Runs Rolebook Sharing safely in production: the storage migrations on every deploy, one scheduled pruning job with alerts, shared secrets across instances, what Rolebook never deletes, and when a rollback is allowed. Use when the user asks how to deploy, migrate, or upgrade sharing, schedule or fix pruning, set retention for sharing records or audit history, rotate sharing keys, run several instances, or roll sharing back."
license: Apache-2.0
compatibility: "Production TypeScript apps running Rolebook Sharing (Node 24+ or Bun 1.4+)."
---

# Run sharing in production

Run the sharing migrations on every deploy, schedule exactly one pruning job, keep the sharing secrets the same on every instance, and leave alone what Rolebook never deletes.

<!-- rolebook:requirements -->

## Check the starting point

1. Confirm the app uses Rolebook Sharing: a module creates `sharing` once at startup with a storage adapter.
2. If it does not, run `rolebook-add-sharing` first and stop.
3. Find how the app deploys and where a one-off step can run before the new version serves traffic.

<!-- rolebook:requires sharing-postgres -->

If the adapter is the PostgreSQL one, follow `references/postgres.md`.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-sqlite -->

If the adapter is the SQLite one, follow `references/sqlite.md`.

<!-- /rolebook:requires -->

Any other adapter: stop. This skill covers only the adapters named above.

## Agree the plan with the user

1. Propose the deploy step that runs the migrations: one process, every deploy, before the new version serves.
2. Ask the three pruning questions of `rolebook-add-sharing` again if the app has no answers yet: the longest client retry window, the invitation retention the app owner chose, and any tenant under a legal hold.
3. Propose the one scheduler that runs the pruning job, and how often (daily is enough).
4. Ask where alerts go: a failed migration, a pruning job that has not succeeded for two days, and a `RetentionSchemaError`.
5. Show the plan and get a yes. Write nothing before the yes.

## Run the migrations on every deploy

Follow the storage reference.

1. Run the complete migration list on every deploy and every upgrade. Every step can be re-run.
2. Never skip a step because a step with that name ran before. Steps keep their names across releases while their SQL changes.
3. Run one migration process at a time.
4. A failed migration fails the deploy. Fix the cause and run the whole list again; it resumes where it stopped.
5. If the app uses `createVersionedSharing()`, the policy-store migrations run in the same step (see `rolebook-custom-roles`).

## Keep the secrets the same everywhere

1. Every instance uses the same `SHARING_LISTING_CURSOR_KEY`. With different keys, a cursor from one instance answers `INVALID_CURSOR` on another.
2. To rotate it, pass a list of at most 8 keys with the new key first: the first key seals and every key opens. Remove the old key in a later deploy; a cursor sealed under it then answers `INVALID_CURSOR`, and the client restarts from the first page.
3. `SHARING_INVITATION_KEY` is one key. Changing it invalidates every outstanding invitation. Rotate it only after the user agrees that pending invitations must be issued again.
4. Generate new keys with `generateListingCursorKey()` and `generateInvitationTokenKey()`, as `rolebook-add-sharing` did. Never print, store, or commit a real key.

## Schedule pruning

Follow `references/prune-job.md`.

1. Exactly one scheduled job runs the `pruneSharing` function from `rolebook-add-sharing`, from one scheduler, never from a request and never as a timer in every replica.
2. Log every call's scope, cutoffs, and deleted counts. Pruning leaves no record of its own.
3. `RetentionError` means the job's options are wrong. `RetentionSchemaError` (`SCHEMA_NOT_UPGRADED`) means the migrations have not run: run them, then the job.
4. Alert when no run has succeeded for two days.
5. A tenant dropped from the job's tenant list is never pruned again. Prune or erase an offboarded tenant's sharing rows before removing it from the list.
6. Pruning is not an erasure mechanism. A request to erase a person's data goes to the user.

## Know what is never deleted

1. Audit rows, lifecycle idempotency records, and revision floors are never pruned. Audit rows are the access history, and a deleted revision floor could let a re-created resource repeat old revisions.
2. Never write a job that deletes them.
3. If the user needs a retention period for audit history, stop. Rolebook has no audit pruning, and removing those rows is the app owner's decision as the data controller. Say so.
4. Audit rows keep actor and subject identifiers, which hold no email address unless the app's subject ids are email addresses.

## Roll back only when asked

1. Never roll sharing back on your own. Rolling back drops sharing tables.
2. If the user asks, follow the rollback section of the storage reference, and only print the steps for review.
3. Before anyone runs them: freeze sharing writes, export the owner, member, invitation, audit, lifecycle, idempotency, and revision-floor data, restore the previous store, and check that access lists match.
4. Audit history is kept by default. Dropping it destroys the history for good: only with the user's plain yes.

## Check your work

1. The migrations run from one process on every deploy, before serving, and a failure fails the deploy.
2. No runner skips a step by its recorded name.
3. Every instance has the same listing cursor key and invitation key.
4. Exactly one scheduled job prunes, with the agreed retentions, and it logs every call.
5. An alert fires when pruning has not succeeded for two days.
6. Nothing deletes audit rows, lifecycle idempotency records, or revision floors.
7. Nothing rolled back without the user's yes.
