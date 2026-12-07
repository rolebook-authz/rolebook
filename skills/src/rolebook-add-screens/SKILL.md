---
name: rolebook-add-screens
description: "Adds sharing screens and permission-aware buttons to an app that already uses Rolebook Sharing: a share dialog with owner, members and invitations, an access history panel, and buttons hidden or disabled when the user cannot use them. Use when the user asks for a share button or dialog, a members list, an activity or audit panel, or to hide actions a user is not allowed to take."
license: Apache-2.0
compatibility: "TypeScript web apps with Rolebook Sharing routes already configured (Node 24+ or Bun 1.4+)."
---

# Add the screens

Add a share dialog, an access history panel, and buttons that hide or disable themselves when the user cannot use them. Build them in the app's own UI.

<!-- rolebook:requirements -->

## Check the starting point

1. Confirm `rolebook-add-sharing` is done for this type: a module exports `sharing`, and the sharing routes exist.
2. If they do not, stop.
3. Build in the app's own UI framework, components, and styles.
4. Add no new UI dependency without a yes.

## Hide what people cannot use

Follow `references/buttons.md`.

1. A route returns the `allowed` record from `permissions()`.
2. The page shows or disables each control from that record.
3. The server still checks every action.
4. Never send `decisions`.
5. On `NOT_FOUND_OR_DENIED`, show the not-found state.

## Build the share dialog

Follow `references/share-dialog.md`.

1. Read access with `describeAccess()`.
2. Show the owner, members with their role label and end date, and invitations only when they are present.
3. Add (with an optional end date), change role (set, keep, or clear the end date), remove, transfer ownership, invite, and revoke an invitation by calling `shareProject`, `changeProjectRole`, `unshareProject`, `transferProject`, `inviteToProject`, and `revokeProjectInvitation` from `rolebook-add-sharing`.
4. If one of those routes is missing, add it in `rolebook-add-sharing` first.
5. Each submit creates a new `Idempotency-Key` with `crypto.randomUUID` and, for dated commands, fixes the date in the same step.
6. A retry resends that key and that date unchanged.
7. On `INVITATION_NOT_DELIVERED`, say so and let the user try again as a new action.
8. On `INVITATION_DELIVERY_FAILED_PENDING`, say the invitation could not be sent and is still pending, and show its row in the dialog with its revoke control.
9. Show a plain message for each result `code`.
10. Read the access again after a change.

## Show the history

Follow `references/history.md`.

## Check your work

1. Every hidden control's action is still checked on the server.
2. The browser receives only `allowed` and the fields the screen shows.
3. Each submit has one idempotency key, reused on retry.
4. No token appears in the dialog.
5. History paging uses only the returned cursor.
