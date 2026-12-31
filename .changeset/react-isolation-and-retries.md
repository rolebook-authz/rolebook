---
"@rolebook/react": minor
---

Changing the actor or tenant of `SharingProvider` no longer lets an earlier write reach the new identity's callbacks. A write that is not sent yet is never sent. For a write already sent, an invitation token whose handoff has not started is handed to nobody, and its outcome reports `delivery: "failed"`. Callbacks and scope now take effect when React commits, so a suspended or discarded render changes nothing.

Unmounting a `SharingProvider`, also by giving it a new `key`, stops it in the same way: a write that is not sent yet is never sent. A write already sent still settles and calls the callbacks that provider was given, but no longer reads access again under the credential of whoever signed in since. To suppress those callbacks too, change `scope` on the same provider.

A provider or component hidden behind a `<Suspense>` fallback or in a React `<Activity>` starts nothing
while hidden, nor before it is first shown: its mutation methods answer `RESOURCE_UNAVAILABLE`, and its `reload`
and `loadMore` do nothing. When the provider is hidden, a write that is not sent yet is never sent, also
after the provider is shown again. A write already sent settles, and its outcome is there on reveal. A
hidden provider reads no access: what a write changed or what expired meanwhile is read once on reveal.
An access load in progress when the provider is hidden starts no fallback read and no revision retry; it
is read again on reveal. A load of an earlier scope starts none either, from the commit of the new scope.
An error message takes focus once, not again on every reveal. `InviteMember` keeps a one-time copy link
that arrives while an `<Activity>` hides it, and offers it on reveal of the same view. The `reload` of
`useSharingAccess` does nothing once its component has unmounted or shows another scope, resource or
client, nor in a layout effect of a child on mount; call the hook in the child instead.

Mutation methods kept from before a change of scope, resource or client, or from an unmounted component, do nothing and answer `blocked` with `RESOURCE_UNAVAILABLE`. A write that is stopped before it is sent, and a runner that is no longer active, answer `blocked` with the new reason `SCOPE_CHANGED`. Its text is the new message `blocked.SCOPE_CHANGED`, which is optional in `SharingMessages`, so complete catalogs still compile. `createSharingMutationRunner` accepts an optional `isActive` to stop a runner in the same way.

`useSharingMutations` and `useAuditLog` return empty state from the first render after such a change, instead of the previous view's outcome, events or cursor. Calling `loadMore` twice reads one page. A component mounted in the render that changes `now` reads the new clock.

A retry is checked against `retryWindow` again after the intent store confirms its claim. If the window
closed meanwhile, nothing is sent and the claim is undone, without changing a record that another tab
settled or claimed. An undone claim still counts in `attempts`, which never goes down while the intent's
record exists. If the record was settled and another tab then restored it, a repeated undo can at most
turn a claim from `pending` to `unknown`: it deletes nothing and lowers no count. An intent store that
answers a claim with what another tab wrote since sends nothing, and the status of a record that replaced
the retried or released one is not reported. A submission is reported as in flight from the moment its
record is stored, so nothing else in that runner retries, resolves or abandons it before it is sent, also
not a retry or reconcile that started earlier. A submission or retry that is still waiting when another
operation of its runner hits a storage fault is not sent: what it wrote is undone, and it answers
`STORAGE_FAULT`, also when the store has recovered by then. When two attempts at one command both lose
their record, the fault of the newer one that was sent is kept, whatever a third attempt that was not
sent does meanwhile. When a sent write lost its record and the same command was submitted again, but that
submission is undone before it is sent, the record of the sent write takes its place in the same store
update. The command therefore stays blocked as unresolved, and is not sent a second time, also when
several submissions are undone in turn, when the undo only succeeds later, or with an `IntentRegistry` of
your own. When the undo puts it back, it can be retried without submitting the command again. `abandon`
first tries to finish such an undo, so that the write that was sent is what is abandoned. When the undo
fails again, `abandon` changes nothing and answers `STORAGE_FAULT`, also when the store finds no record or
cannot be read. Until the undo is finished, `unresolved` lists the write that was sent, with
`storageFault`, and `reconcile` resolves that one, unless another tab changed the record of the submission
that was not. That submission is then resolved or released by itself, and the write that was sent blocks
the command again afterwards, with its saved command. When another tab removes that submission, the next
`submit` of the command restores the write that was sent instead of sending the command again. When a
`newKey` repeats the key of such a write, the command can be retried only within the retry window of the
earlier one, in whichever order the two time out, also when the store fails for one of them. A late answer
about the earlier one, from the server, `resolveOutcome` or `acknowledgeDuplicateRisk`, does not delete the
record of the later one, end its block or drop its command, also when both were made in the same
millisecond, and a refusal of the later one neither deletes the record they share nor ends the block of the
earlier one. This tells writes of the same millisecond apart within one runner only: across tabs or runners,
`newKey` must return a unique key for each submission, as the default, a fresh UUID, does. A `retry` or
`abandon` that read the earlier record leaves the later one alone. `retry` answers `IN_FLIGHT` while the
later one is in flight and `NOT_FOUND` once it is not, also when the later one has another key, and also when
it replaced the record while the store confirmed the claim: nothing is sent then. `abandon` answers in the
same way, but one that was already waiting for the store when the later one was submitted answers `NOT_FOUND`
in both cases. When an applied write leaves such a record (`recordRetained`), the page keeps its command, so
`retry` works within the retry window, which is then no longer than that of the applied write. A later write
submitted while the applied one is still being settled is stored with that window, so other tabs keep to it as
well, when the page that submits it knows that window by then and no `release` of the applied one still waits for
the store. With an `IntentRegistry` of your own, other tabs may learn it only once the record is `unknown`, and
not at all when your store fails as the window is written: then only this runner keeps to it. The same bound
holds when `resolveOutcome` answers `"applied"` for the earlier one, or when the earlier one times out after
another write with the key was applied, and `unresolved` reports it in `retryBlocked`. A write submitted
while the `release` of an earlier one with its key still waits for the store keeps its own retry window once
that release is confirmed, and takes that of the earlier one when the release fails, as does one submitted
after that. That window ends when a release is confirmed, or when a later write with the key is settled with nothing
left in storage: by its own applied answer from the server, by `resolveOutcome` when no earlier write with the key is
still a storage fault, or by a refusal of the server that deletes its own record when no earlier release has failed.
An answer of `resolveOutcome` alone while an earlier write is a storage fault, a refusal after an earlier release
failed, an applied write that the store failed to settle, and the removal or undo of a submission that was never sent
do not end it. A record that is already `unknown` takes the window of an applied write in `sentAt`,
`retentionMs` and `updatedAt`, and keeps its `createdAt` and `attempts`, also when its own write times out, so other
tabs still tell it from the earlier write. When the release fails, a record that was stored as `pending` meanwhile keeps its own window for other tabs until its write ends or
it becomes `unknown`. A write that times out
while its `release` waits for the store reports its outcome only once the release has answered, and is not
restored when that is confirmed. When that write is a storage fault, `submit`, `retry`, `reconcile` and
`abandon` wait for that release too, because they first recover it. A refusal of the later one keeps the
command of an earlier one that is still in flight, so
that one can be retried when it times out. A store that reads back a record another tab wrote with a longer
retry window or an earlier `updatedAt` does not confirm an unresolved write: that is a storage fault, which keeps
the shorter window and the later `updatedAt`.
When another tab abandons a write in flight and the server then refuses it, the outcome is `unknown` with `concurrentAttempt`, and the
abandoned record stays. When such a write is released while its request is still running, a later timeout
does not restore the record, and the next `submit` sends the command again. With an `IntentRegistry` of
your own, a command counts as in flight from the moment `submit` calls `begin` until that answers or
throws, and an answer about an earlier write deletes no record that such a call may just have created. When that registry
returns intent ids of its own, or `submit` started while Web Crypto was unavailable, every intent of the runner
counts as in flight meanwhile. A concurrent double click can then leave a refused write as `unknown`, or an applied one with
`recordRetained: true`, until it is retried or resolved. A `begin` that throws may have stored a record. What
started before it then leaves that record alone: when a record stays, an applied write reports
`recordRetained: true` and a refused one is `unknown` with `concurrentAttempt`. When nothing is stored, the
applied write settles as usual. `release` answers `ACKNOWLEDGEMENT_REQUIRED`, and `retry` and
`abandon` answer `NOT_FOUND`. A `retry` whose claim was still being confirmed reads the record again before it
sends, and answers `STORAGE_FAULT` when that read fails. `abandon` answers `invalid` when your registry throws
a `SharingCommandError`. When the store confirms only late that a write left nothing, and another operation of
the runner has found a record with its key since, the store is asked again: the command, saved or in the
page, and the retry window are kept while that record is there, or when the store cannot be read. The same
holds for a `release` that the store confirms late, unless that record was abandoned again. The saved command is
also kept when the record that was found has another key, such as another tab's new attempt at the same command,
and is still there or the store cannot be read. When that check finds a record with the write's own key instead,
everything is kept, and an applied write reports `recordRetained: true`. A `newKey` that gives two intents one
key no longer mixes up which of their commands were saved, settled or released. A retry whose runner stopped while it waited answers
`SCOPE_CHANGED`, not `RETRY_COMMAND_UNAVAILABLE` or `NOT_FOUND`.

A command is loaded from and removed from the `retryCommands` store that saved it, also after that prop
or `client` changed. An actor, tenant or provider that is gone neither saves nor loads commands. Saves
and deletes of one intent in one store run in order, and a command is kept while another provider or
another `intentStore` still needs it, also after a remount under a new `key`. Pass the same
`retryCommands` and `intentStore` objects on every render and after a remount: a new object counts as
another store. Resolving, releasing or retrying a submission that was never saved deletes nothing from
the store, also when `retryCommands` was only given afterwards or `client` changed while the write was in
flight, however many writes followed. The same holds when the intent store kept a submission but failed
to confirm it. A command that two clients settle is deleted once, from the store that saved it, and is
not loaded from another store afterwards. A command whose save was cancelled is not loaded from that
store, also when it is still the configured one, unless an earlier submission with the same key had saved
it there. A command that one key saved in two stores is deleted from both. When a `newKey` repeats a key, a
late answer about the earlier write does not delete what was saved for the later one, also after a change
of `client` or a remount, or while the later one is still in flight. When a write is resolved while an
unsent submission of its command cannot be undone yet, its saved command is deleted, once, when that undo
succeeds. There is one exception: when only that unsent submission had saved the command, and a record with
another key was stored during the undo, the command is kept for that record. Settling a write whose own command
was never saved does not delete it later, so it may remain until the same command is saved and settled again,
or your store expires it.

An `IntentPanel` rendered on its own closes its confirmation and no longer calls `onOutcome` for an
earlier action once its `mutations` show another scope, resource or `client`, or once it unmounts, also
in React 18 while a `<Suspense>` fallback hides it. An action that settles while the panel is hidden
calls `onOutcome` once, when the panel is shown again, also when several do. Pass it the object
`useSharingMutations` returned, not a copy: with a copy, the panel notices only a new scope.

`CustomRoleEditor` starts a new draft when `tenantId` changes, and does not call `onSaved` for a save of an earlier tenant, even after returning to it, nor for a save still running when the editor unmounts or `editing` changes to another role. It does call `onSaved` when the reloaded `roles` no longer have the edited role. An editor hidden in a React `<Activity>` or behind a `<Suspense>` fallback no longer stays at "Previewing…" or "Saving…" when it is shown again; a save that ends while it is hidden is shown then, without a call to `onSaved`. A preview started right after new props arrive no longer stays at "Previewing…". Undoing an edit no longer restores an invalidated preview, no preview starts while a save is running, and the template cannot be changed while the role is marked for removal. The message `roles.blocked.stale` is no longer shown; `roles.blocked.noPreview` is shown instead.

Skills unchanged: no skill describes React provider hooks or the custom role editor.
