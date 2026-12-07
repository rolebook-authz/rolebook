---
name: rolebook-write-adapter
description: "Writes a Rolebook Sharing storage adapter for a database the first-party adapters do not cover, and proves it with the @rolebook/sharing-testkit contract suite before any route uses it. Use when the user wants Rolebook Sharing on another database or storage layer, asks to implement SharingAdapter, or wants to check that an existing adapter meets the sharing security contract."
license: Apache-2.0
compatibility: "TypeScript projects implementing a custom Rolebook Sharing storage adapter (Node 24+ or Bun 1.4+)."
---

# Write a storage adapter

Implement `SharingAdapter` for the app's database, then run the adapter contract suite against it until every case passes.

<!-- rolebook:requirements -->

## Check the starting point

1. Confirm the app has a Rolebook policy with the shared resource type. If it does not, run `rolebook-setup` first and stop.
2. If the adapter exists already and the user only wants it checked, go to "Run the contract".

<!-- rolebook:requires sharing-postgres -->

If the app's database is PostgreSQL, stop. Use `rolebook-add-sharing` with the first-party adapter.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-sqlite -->

If the app's database is SQLite, stop. Use `rolebook-add-sharing` with the first-party adapter.

<!-- /rolebook:requires -->

## Agree the model with the user

1. Explain that an adapter is security code. It holds owners, members, invitations, idempotency records, and audit events, and it decides nothing about access, but every guarantee below rests on it.
2. Ask whether the database can make each mutation atomic: one transaction that checks the resource and sharing revisions, locks the eligibility rows, writes the change, the idempotency record, and the audit event, or writes none of them.
3. If it cannot, stop. Say that the adapter cannot meet the contract on that database.
4. Ask for the authoritative tenant-member table the eligibility fence must lock.
5. Propose the tables for one resource type: owner, member, invitation, idempotency, and audit, keyed by tenant and resource id, never by a polymorphic resource type column.
6. Show the proposal and get a yes. Write nothing before the yes.

## Read the interface

1. Read `SharingAdapter` and every type it names in `node_modules/@rolebook/sharing/dist/types.d.ts`. Each method's comment is part of the contract.
2. Read "Adapter upgrade note", "Audit history", and "The in-memory adapter is not a production adapter" in `node_modules/@rolebook/sharing/README.md`.
3. Read `node_modules/@rolebook/sharing-testkit/README.md`. It states what the contract fixture must do.
4. Use only what those files and this skill show. If a method's behaviour is unclear, say so and stop.

## Keep these guarantees

1. Every read and write is scoped by the tenant id it is given.
2. The subjects in `requiredEligibleSubjects` are locked, or checked again, in the same read snapshot or the same mutation transaction. A fence answer counts only when it is literally `true`.
3. `requiredAuthorizationFacts` are locked and compared in the mutation transaction. If the adapter cannot do that, the mutation fails closed.
4. `applyMutation` compares the expected resource version and sharing revision, writes the change, records the idempotency key with its fingerprint, and appends the audit event, all in one transaction. A key reused for another fingerprint is a conflict.
5. A resource has exactly one owner, and a group subject never owns one.
6. `readAccess` and `readAccessBatch` leave out a membership at or past its `expiresAt`. A grant and an invitation acceptance replace an expired membership, a role change keeps, sets, or clears the expiry, and a revoke deletes an expired membership too.
7. `readAccessBatch` rejects more than `MAX_ACCESS_BATCH_SIZE` (200) ids, and `listCandidates` rejects more than `MAX_CANDIDATE_HINT_SIZE` (256) `resourceIds`.
8. `listCandidates` throws `InvalidCursorError` for any cursor that is not a non-empty string of at most `MAX_OPAQUE_ID_LENGTH` (128) characters. Pages and candidates are frozen object literals with no accessors.
9. Every initialization mints an incarnation id that survives ownership transfers and moves. Every snapshot reports it as `incarnationId`, every audit row is stamped with it, and `listPendingInvitations` and `listAuditEvents` answer `undefined` when the incarnation they are given is no longer live.
10. `listAuditEvents` lists newest first by `occurredAt`, then by event id in the byte order of its UTF-8 encoding, both descending. It throws `InvalidCursorError` for a cursor it did not issue for that tenant and resource, and a `RangeError` for a limit outside 1 to `MAX_AUDIT_PAGE_LIMIT` (100) or a cursor longer than `MAX_AUDIT_CURSOR_LENGTH` (512).
11. Invitations store only the token digest. Consuming an email invitation checks the exact recipient again in the same transaction; without a database-local identity to lock, email invitations fail closed.
12. `resourceDeleted` and `resourceMoved` answer `unsupported` unless the adapter owns the resource row and all sharing state in one transaction.
13. Set `policyFence: "enforced"` only if the adapter checks the expected policy inside each mutation transaction and refuses a mutation that carries none (`rolebook-custom-roles` needs it).

## Run the contract

Follow `references/contract.md`.

1. Write the contract fixture over a fresh, empty database per case.
2. Register every case from `sharingAdapterContract()` with the app's test runner. Never skip, edit, or loosen a case.
3. The pruning case runs only when the adapter also has `pruneSettledRecords`; otherwise it warns once. Pruning is optional.
4. If the adapter serves teams, also run `sharingTeamsContract()` with the fixture its README describes.
5. If the adapter enforces the policy fence, also run `policyVersionsContract()`, `customRolesContract()`, and, for its policy store, `policyStoreContract()`.
6. A failing case is a bug in the adapter. Fix the adapter, never the case.
7. The suite does not replace database tests. Add tests that a failed mutation rolls back every write of its transaction, that two writers on one resource leave one result, and that the same resource id in two tenants stays apart.

## Use it

1. Only when every case passes, pass the adapter to `createProjectSharing` where `rolebook-add-sharing` passes a first-party storage adapter, and continue with that skill's identity, policy, routes, and tests.
2. Give every new record its owner in the transaction that creates it, through the adapter's own initialization, so no record is ever ownerless.
3. Run the adapter's own schema migrations on every deploy.

## Check your work

1. Every case of `sharingAdapterContract()` is registered and passes.
2. The fixture shares one clock between the adapter and the sharing module, starting at `2025-01-01T00:00:00.000Z`.
3. `useNonBooleanFences` and `useNonBooleanFactRevalidation` change the callbacks the adapter already holds.
4. Every mutation is one transaction with its idempotency record and audit event.
5. No query runs without the tenant id.
6. No route uses the adapter before the contract passes.
