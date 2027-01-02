# @rolebook/react

Headless sharing state and accessible React components for the
[Rolebook Sharing HTTP API](../http/README.md), over `@rolebook/client`.

- `@rolebook/react/core`: the framework-neutral contract (access cache, durable mutation intents,
  messages). No React import.
- `@rolebook/react`: everything in `core`, plus `SharingProvider`, hooks, and the components
  `MembersList`, `InviteMember`, `OwnershipTransfer` and `AuditLog`.
- `@rolebook/react/admin`: administration components over injected transports:
  `ApprovalInbox`, `AccessExplainer`, `PersonAccessView`, and the operator-only
  `CustomRoleEditor`. See [Administration components](#administration-components).

The server authorizes every read and write. Nothing here is a permission: hints only decide which
controls to offer. [DESIGN.md](./DESIGN.md) is the full contract (state machine, identities,
storage, atomic admission, retry horizon).

## Install

`@rolebook/react`, `@rolebook/client` and `@rolebook/sharing` are on npm under the `@rolebook` scope.

`react` (18.3 or 19), `@rolebook/client` and `@rolebook/sharing` are peer dependencies. The
package has no runtime dependency and adds nothing to the server-side packages.

## Use

```tsx
import { createSharingClient } from "@rolebook/client";
import { AuditLog, InviteMember, MembersList, OwnershipTransfer, SharingProvider } from "@rolebook/react";

const client = createSharingClient({ baseUrl: "/api/sharing" });
const roles = [
	{ value: "viewer", label: "Viewer" },
	{ value: "editor", label: "Editor" },
];

export function ProjectSharing({ session, projectId }) {
	const resource = { type: "project", id: projectId };
	return (
		<SharingProvider
			client={client}
			scope={{
				actor: session.userId,
				tenant: session.tenantId,
				policy: session.policyVersion,
				...(session.mfa ? { context: "mfa" } : {}),
			}}
			actions={{
				members: "manage_members",
				invitations: "manage_invitations",
				ownership: "transfer_ownership",
			}}
			retryWindow={{ serverRetentionMs: 25 * 24 * 60 * 60 * 1000 }}
			onInvitationIssued={({ invitationId, token }) => ({
				copyLink: () => navigator.clipboard.writeText(`${location.origin}/join/${invitationId}#${token}`),
			})}
			searchDirectory={(query, { signal }) => searchWorkspaceMembers(query, { signal })}
			describeSubject={(subject) => directoryName(subject)}
		>
			<MembersList resource={resource} roles={roles} />
			<InviteMember resource={resource} roles={roles} />
			<OwnershipTransfer resource={resource} formerOwnerRoles={roles} />
			<AuditLog resource={resource} />
		</SharingProvider>
	);
}
```

### Invitations need an API that issues them

`InviteMember` sends `issueInvitation` through the Sharing HTTP API, and the API answers the first
`APPLIED` invitation with its token. The kit hands that token once to `onInvitationIssued` (as
above, a one-time "Copy invitation link"); it never renders or stores it. So the example works only
when the API is mounted over a `sharing` that allows `issueInvitation`, which means the inviting
browser receives invitation tokens. Choose that deliberately.

The Rolebook agent skills mount the API by default over a `sharing` that refuses `issueInvitation`
(security rule 18), and issue invitations from a server route that delivers the token to its
recipient. With that mounting, leave out `InviteMember` and `onInvitationIssued`, and point the
application's own invite form at that server route. `MembersList`, `OwnershipTransfer` and
`AuditLog` work unchanged, and `MembersList` still lists and revokes pending invitations. When
invitations go to existing users only, pass `allowEmail={false}` to `InviteMember`.

`scope` values are labels the application already trusts. They key caches and intents; they are
never sent. Pass the deployed policy version and anything else that changes the server's answers
(an MFA level, an impersonation session) so cached answers are never reused across them.

**Keep `scope` equal to the session the `client` sends.** The kit cannot check it: no operation
returns the authenticated actor. Update `scope` before anything is sent under a new credential, and
watch for changes made in other tabs (cookies are shared): re-read the session on focus and
visibility, and listen for a cross-tab signal. The demo does both, and also asserts on every
Sharing request the session its page shows; its server refuses, before running anything, a
request whose cookie says otherwise. That is a demo-side same-request check, not something the kit
can provide: the server stays authoritative, and a race-free session binding needs the
application's own server protocol. See DESIGN.md, "Keeping the scope in step with the session".

## What the kit guarantees

- **Hints are hints.** `permissions()` becomes `allowed`, `not_allowed` or `no_hint` per mapped
  action label. `no_hint` (nothing mapped, re-reading, failed) is not a denial; without a fresh
  answer offering it, a control is not offered unless `offerWithoutHint`. While an answer is
  re-read (`stale`), the current hints are all `no_hint`, but the controls the last fresh answer
  offered stay mounted and disabled (`aria-disabled`), keeping focus and drafts. No hint covers the
  delegation ceiling; the server may still refuse.
- **States.** Access is `loading`, `fresh`, `stale` (display only, no hints), `denied` or
  `unavailable`. A mutation is `applied`, `not_applied`, `unknown`, `blocked`, `abandoned`,
  `released`, `unavailable`, `invalid` or `storage_fault`. `applied`, `not_applied`, `unknown` and
  `storage_fault` follow a sent request; the others sent nothing. `storage_fault` may have applied,
  like `unknown`, but unlike `unknown` it has no verified durable unresolved fence (the store could
  not confirm one; see DESIGN.md, "Storage faults").
- **Conditional writes.** Pass the reviewed `sharingRevision` as `expectedSharingRevision` to
  `submit`. A stale first attempt returns `SHARING_REVISION_CHANGED`. Reload and review access
  again. Retries must carry the original revision, including after a page reload.
- **No duplicate sends.** Every mutation is admitted atomically under a key bound to tenant, actor
  and the command excluding its revision precondition, across clicks, registries and
  tabs. The default store is `localStorage` serialized by `navigator.locks`; without Web Crypto or
  an atomic store nothing is sent. Changing policy or context does not unblock an unresolved
  command. Every inconclusive ending keeps or restores an unresolved fence for the intent; if the
  store cannot even confirm that, the outcome is `storage_fault` and that page sends nothing more
  until it can. This protection depends on a working atomic store: after an unacknowledged
  destructive storage failure, other tabs and reloads are not protected until the intent is
  resolved (DESIGN.md, "Storage faults").
- **No automatic retry of an ambiguous outcome.** A retry happens only on an explicit `retry()`
  call, with the original key, inside the declared `retryWindow`, with no clock rollback, while the
  resource is still reachable. A retry's refusal never resolves the original.
- **Abandon is not forget.** An abandoned intent keeps blocking the identical command until
  `resolveOutcome` settles it or `acknowledgeDuplicateRisk` returns `true`.
- **Secret-minimal storage.** The browser keeps digests, kind, key, status, times and window, never
  payloads, emails, roles or tokens. Invitation tokens go once to `onInvitationIssued` and are never
  stored or rendered.
- **Accessible.** Labelled controls and tables, polite status and focused alert regions, focus
  handoff to errors, focus-trapped confirmation dialogs (Escape cancels, focus returns), local
  messages for every failure code (server text is never shown), and `messages` / `formatMessage`
  for localization. Visually hidden labels use the class `rolebook-visually-hidden`; style it in
  the application. Temporarily refused actions use `aria-disabled="true"` (so focus stays); style
  `[aria-disabled="true"]` visibly in the application, as the demo does.

## Application seams

| Prop | Purpose |
| --- | --- |
| `intentStore` | An injected atomic store (for example IndexedDB) instead of `localStorage` + Web Locks. |
| `retryWindow` | Declared server idempotency retention, minus margin. Without it, no retry is sent. |
| `retryCommands` | Secure, application-owned storage of the exact command, for retry after reload. |
| `resolveOutcome` | Authoritative answer (`applied` / `not_applied` / `unknown`) for an unresolved intent. |
| `acknowledgeDuplicateRisk` | Lets an abandoned intent be released after explicit acknowledgement. |
| `onInvitationIssued` | The one place an invitation token is handed over. Required for invitations. |
| `searchDirectory`, `describeSubject` | The application's directory and display names. |
| `messages`, `formatMessage` | Localization. |

## Administration components

`@rolebook/react/admin` renders administration reads and actions. Each component takes plain
async functions as its transport (wire them to your own server routes) and needs no
`SharingProvider`. They are UI only: the server authorizes every read and every action, and
nothing here enforces anything. A missing transport, a failed read or an answer that is not the
documented shape renders an explicit unavailable or error state, never an empty "all clear" or an
enabled action.

| Component | Transport | Shows |
| --- | --- | --- |
| `ApprovalInbox` | `governance` (`governance.*`), `holds` (`guardrails.approvals.*`) | Quorum requests and guardrail holds in separate tabs, with separate statuses and actions. A hold approval is a grant repeatable until `grantExpiresAt`, never single-use. |
| `AccessExplainer` | `transport.explain` (`sharing.explain`; `createSharingClient().explain` fits) | Outcome, deciding rule, every rule with its condition tree, and provenance. |
| `PersonAccessView` | `transport.forPerson` (`access.forPerson`) | A person's allowed and refused actions and reasons per resource, paged; membership shown as unknown when absent. |
| `CustomRoleEditor` | `operatorTransport` (`customRoles.preview`, `.usage`, `.set`) | A template-bounded role editor with the blast radius before save. |

**`CustomRoleEditor` is an operator / connector surface.** Whoever can call `customRoles.*` can
change every tenant's access, and Rolebook does not authorize that caller
([security model](../../docs/SECURITY_MODEL.md), "Trust boundaries"). Render it only in an operator
console whose server authenticates and authorizes the operator; tenant actors must never reach
`customRoles.*`. Save is refused until a preview of exactly the current draft has completed with
`PREVIEWED` and `COUNTED` answers for this tenant, changes something, and every change ends
`available` (or `retired` for the role the draft deliberately removes). Any edit invalidates the
preview. Save sends the preview's `revision` and `generation` as `expectedRevision` and
`expectedGeneration`.

## Headless use

```ts
import {
	createIntentRegistry,
	createSharingAccessStore,
	createSharingMutationRunner,
} from "@rolebook/react/core";

const access = createSharingAccessStore({ client, actions: { members: "manage_members" } });
const runner = createSharingMutationRunner({
	client,
	registry: createIntentRegistry({ retryWindow: { serverRetentionMs: 25 * 86_400_000 } }),
	onChanged: (scope, resource) => void access.invalidate(scope, resource),
});
const outcome = await runner.submit(scope, {
	kind: "grantRole",
	resource: { type: "project", id: "p1" },
	subject: { type: "user", id: "u2" },
	role: "viewer",
});
```

## Run the full demo

`example/` is a complete, executable sharing screen: a real `@rolebook/sharing` instance on the
in-memory adapter behind the real `@rolebook/server` handler (`example/server.ts`), used from the
browser through the real `@rolebook/client` (`example/app.tsx`). Nothing in it is a stub client.

```bash
bun run build:packages                 # once, from the repository root
bun run --cwd packages/react demo      # http://127.0.0.1:4593  (PORT=… or --port … to change)
```

What to try:

| Flow | How |
| --- | --- |
| Identity and tenant switch | "Acting as": Olivia (owner), Mateo (manager), Eden (editor), Vik (viewer), Nia (eligible, no access) in Acme; Gina and a second Olivia account in Globex. The server reads only its own session cookie. |
| Permission states | "Permission hints" shows `fresh` / `denied` and `allowed` / `not_allowed` / `no_hint`. Mateo's hints allow member management, yet the server refuses changing Eden (the delegation ceiling is never hinted). |
| Members, role and expiry | Change a role or access end and save; remove a member through the confirmation dialog. |
| Invitations | Invite by email or directory search, then "Copy invitation link" once. Open the link, act as the invitee, accept. The token goes only to the app's `onInvitationIssued` closure and the address bar fragment is cleared on load; it is never rendered or stored. |
| Ownership transfer | Search the directory, choose the new owner and a role to keep, confirm. |
| Paged audit | "Activity" reads three events per page and refreshes when the sharing revision changes. |
| Unknown outcomes and recovery | "Lose the response to the next change" makes the next `sharing.execute` apply on the server while the browser receives a 502. The change shows as unknown, survives a reload (localStorage + Web Locks, digests only), blocks an identical resubmit, and is sent again only by "Retry" with its original key, which answers `ALREADY_APPLIED` (for an invitation, a lost token). "Stop waiting" keeps it blocking; "Allow sending … again" asks for confirmation first. |

There is no receipt endpoint and no memory fallback: in a browser without `navigator.locks` every
change is refused before sending. Every Sharing request and directory search the demo makes
asserts the session its page shows; the demo server refuses a mismatch (no sharing operation runs,
and no directory rows are returned). Invitation
secrets are stored only as HMAC digests (`createHmacInvitationTokens`). Demo-only routes live under `/demo/*` and are documented in
`example/server.ts`.

## Development

```bash
bun run --cwd packages/react typecheck
bun run --cwd packages/react typecheck:tests
bun run --cwd packages/react test        # Bun unit, component, SSR, package and demo-server tests
bun run --cwd packages/react test:e2e    # Playwright browser flows against the running demo
bun run --cwd packages/react test:a11y   # only the axe accessibility gate (also part of test:e2e)
```

The tests need the built declarations of `@rolebook/sharing`, `@rolebook/http`, `@rolebook/client`
and `@rolebook/server` (`bun run build:packages` at the root). `test:e2e` needs Playwright's
Chromium (`bunx playwright install chromium` in `packages/react`); it starts the demo itself. Its
checks cover keyboard-only dialogs and focus return, focused live errors, identity and tenant
switches, durable unknown outcomes across a reload, retry, abandon and acknowledged release, the
one-time invitation link and acceptance, paged audit focus, and refusal without Web Locks.
`e2e/axe.spec.ts` runs axe-core (`@axe-core/playwright`, default rule set: WCAG 2.x A/AA and best
practices, no rule exclusions) over the whole demo page in each representative state: owner view,
open confirmation dialogs, pending invitation and acceptance, unknown outcome and intent panel,
paged audit, ownership transfer, refused, denied and other-tenant views. Any violation fails the
run; a control test injects unlabelled controls to prove the scan can fail. Pull requests that
select `packages/react` run it through the same `test:e2e` step.
