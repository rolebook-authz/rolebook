# Delegated AI agent authority demo (SQLite)

A self-contained, deterministic demo of Rolebook's [delegated authority](https://rolebook.dev/docs/sharing/delegated-authority)
on an in-process SQLite database (`bun:sqlite`). It needs no LLM key, no network access, and no
external auth service.

## Why static capability tokens are not enough

A bearer token or static argument constraint can record that Alice approved an agent to edit
`doc_roadmap` for ten minutes. On its own, it does not know when Alice loses her `editor` role on
that document three minutes later, and it does not commit the database mutation inside the same
transaction as the authorization check.

This demo runs ten events in order:

1. **Scoped 10-minute grant:** Alice grants `agent_editor` permission to update only the `title`
   field of `doc_roadmap` (pinned to its live incarnation under tenant `acme`).
2. **Allowed write commits:** `agent_editor` updates `doc_roadmap`'s title inside a managed write
   transaction (`status = "committed"`), returning a sealed `attemptHandle` and receipt.
3. **Out-of-scope resource refused:** `agent_editor` tries to edit `doc_secrets` with the same
   grant and is refused (`REFUSED`).
4. **Escalation refused:** `agent_editor` tries to delegate a broader permission (`document:delete`)
   onward to `agent_helper` and is refused (`widening`).
5. **Live permission loss stops the agent immediately:** The document owner revokes Alice's `editor`
   role on `doc_roadmap` while the agent's 10-minute grant is still active and unrevoked. The
   agent's next edit is refused (`REFUSED`) because Rolebook re-checks Alice's live application
   access inside the write transaction.
6. **Explicit grant revocation:** Alice regains `editor`, then revokes the grant. New agent writes
   are refused (`REFUSED`).
7. **Sealed receipt recovery after revocation:** Retrying the originally committed edit with its
   sealed `attemptHandle` recovers the original receipt (`status = "replayed"`) with no duplicate
   mutation.
8. **Expiry:** Alice grants 10 minutes on `doc_notes`. The agent's edit at minute 9 commits. At
   minute 10 the grant is `expired` and the next edit is refused (`REFUSED`).
9. **Approval required:** The owner grants the deletion of `doc_notes`. The application still refuses
   it (`APPROVAL_REQUIRED`), and the agent cannot approve its own request (`SELF_APPROVAL`).
10. **Approved by a second person:** The reviewer approves, and the same call deletes the document
    (`APPROVED`, `status = "committed"`).

After each refused edit or deletion, the demo checks that the document is unchanged before it goes on.

## What enforces each refusal

The refusals do not depend on how the agent behaves. No model runs here, and the agent never gets the
database connection.

- **Rolebook, inside the write transaction:** the grant's document, field, expiry and revocation, and
  the live access of the person the agent acts for.
- **The application, before the write transaction:** the approval. `deleteNotesForAgent()` in
  `src/demo.ts` is the only deletion the agent can call. It asks `@rolebook/guardrails` first and
  writes only after an allowed decision. Another code path that skips that check would skip the
  approval, so keep one function for each protected action.

## The demo clock

Rolebook judges expiry by SQLite's clock, read in the transaction that writes. `src/clock.ts` wraps the
demo's connection and adds the skipped time to that clock, so nothing sleeps. Use it for demos and
tests only.

## Run it

From the repository root, once:

```sh
bun install
bun run build && bun run build:packages
```

Then run the demo or test suite:

```sh
cd examples/delegated-agent-sqlite
bun run demo
bun run test
```

## Production notes

- **Authoritative inputs:** In production, populate `tenantId`, `actor`, and `identity_projection`
  from your server's authenticated session and database, never from tool arguments or request bodies.
- **Sealing key and restore epoch coordination:** The demo uses a process-local sealing key
  (`generateListingCursorKey()`) and a fixed in-memory `RestoreEpochAuthority`. In production,
  persist the sealing key securely so handles can be recovered across restarts, and back the
  restore-epoch authority with a coordinator outside the database's restore domain so handles issued
  before a backup restore cannot be replayed. See
  [restore epoch coordination](https://rolebook.dev/docs/sharing/checkpoints#restore-epoch-coordination).
- **Database choice:** The same delegated-write API runs on PostgreSQL through
  `@rolebook/sharing-postgres`.
