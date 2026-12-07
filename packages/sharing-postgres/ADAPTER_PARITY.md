# Adapter parity: `@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`

The two adapters implement the same contracts with mostly the same code. Many source files are
deliberately mirrored: same file name, same functions, same control flow, with only the SQL dialect,
parameter style (`$1` against `?`), locking primitive (`SERIALIZABLE` plus row and table locks
against `BEGIN IMMEDIATE`) and time representation (timestamp text against epoch milliseconds)
differing. **A fix in one mirrored file almost always needs the same fix in the other.** Diff the
pair before and after changing either side:

```bash
diff packages/sharing-postgres/src/protected-authority.ts packages/sharing-sqlite/src/protected-authority.ts
```

## Mirrored files

Shared lines are lines identical in both files (`diff --unchanged-line-format`), measured when this
list was written; they show how closely a pair tracks, not a target.

| File in `src/` | Shared lines | PostgreSQL | SQLite | What it holds |
| --- | ---: | ---: | ---: | --- |
| `protected-write-outbox.ts` | 99 | 102 | 102 | Outbox worker API (names and executor type differ) |
| `protected-write-receipts.ts` | 34 | 37 | 37 | Scoped receipt lookup |
| `protected-write-delivery-worker.ts` | 23 | 28 | 28 | Delivery worker |
| `protected-authority.ts` | 794 | 1040 | 962 | Protected and managed runs: authority, fences, seal, journal |
| `mutation-journal.ts` | 597 | 744 | 759 | Receipt, outbox, quarantine and action tables |
| `managed-move.ts` | 519 | 647 | 646 | Managed same-tenant moves |
| `managed-delete.ts` | 156 | 255 | 253 | Managed deletion |
| `managed-write.ts` | 164 | 419 | 421 | Managed field updates and batches |
| `local-identity-projection.ts` | 140 | 159 | 201 | Local identity projection and its fences |
| `mutations.ts` | 347 | 468 | 496 | `applyMutation` planning and writes |
| `rows.ts` | 216 | 265 | 285 | Row decoding |
| `policy-store.ts` | 758 | 1074 | 1148 | Policy store and fence |
| `lifecycle.ts` | 449 | 780 | 698 | Initialization, deletion and move seams |
| `statements.ts` | 347 | 671 | 714 | Shared statement builders |
| `adapter.ts` | 158 | 265 | 283 | Adapter factory |
| `eligibility.ts` | 162 | 245 | 253 | Shipped eligibility and fact fences |
| `reads.ts` | 310 | 885 | 688 | Snapshot, batch, listing and audit reads |
| `retention.ts` | 65 | 190 | 114 | `pruneSettledRecords` |
| `errors.ts` | 57 | 87 | 128 | Error classes |

Dialect-specific by nature, not mirrored line for line: `schema.ts` and the migration helpers,
`sql.ts` (isolation verification and serialization retry against busy retry),
`authorization-clock.ts`, `protected-snapshot.ts` (exact stored-text checks), `pg-executor.ts`,
`search-path.ts`, and SQLite's `bun.ts`, `libsql.ts`, `connection.ts` and `executor-capability.ts`.

## Known differences in mirrored control flow

`protected-authority.ts` runs are shaped the same way in both files (one `ProtectedRunMode`, the
same named steps). These differences remain and are listed so that a reviewer can tell them from
drift. Each is current behaviour; none was changed when this list was written.

- PostgreSQL looks a managed receipt up on the pool before opening the transaction, then again
  inside it; SQLite looks it up only inside.
- PostgreSQL sets `SET LOCAL` lifetime bounds and takes the managed table locks before the
  snapshot (`takeManagedLocks`); SQLite relies on `BEGIN IMMEDIATE` and checks the connection
  (`assertProtectedConnection`) at the start and after the write.
- SQLite's post-write verification runs the eligibility fence again before reading the after state;
  PostgreSQL runs it only in the seal.
- PostgreSQL re-authorizes managed fields after the write only when the managed after-row was
  loaded; SQLite does so whenever an after snapshot exists.
- A move loads the managed after-row right after the move in SQLite, and after the lifetime bounds
  are reset in PostgreSQL.
- A callback run without a callback throws `TypeError` in PostgreSQL and
  `ConsistencyUnavailableError` in SQLite.
- Identity expiry dependencies are checked in SQL against `transaction_timestamp()` in PostgreSQL
  and in JavaScript against the transaction's clock reading in SQLite. The seal receives the loaded
  snapshot in PostgreSQL and the membership expiries as a list in SQLite.

## Shared code

Byte-identical, dialect-free helpers (for example `captureJson` and `present` in
`protected-authority.ts`) stay duplicated for now. Their natural shared home is
`@rolebook/sharing/internal/transaction-runtime`, the internal first-party adapter API both
packages already import; moving them means changing that package's surface, so do it together
with the larger extraction rather than piecemeal.
