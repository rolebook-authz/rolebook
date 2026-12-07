# @rolebook/sharing-better-auth

Better Auth identity and organization-member adapter for `@rolebook/sharing`.

Every directory lookup receives an explicit `organizationId` and `userId`. The adapter never uses
Better Auth's active-organization fallback, never owns workspace invitations, and emits no Rolebook
workspace assignment unless the application supplies an explicit mapping.

Validation, record snapshots, mapped-assignment checks, and invitation matching are implemented
once by `createWorkspaceIdentityAdapter()` in `@rolebook/sharing` and shared with
`@rolebook/sharing-clerk`, so the two adapters enforce the same rules. The only difference is that
this adapter always sets the factory's `requireUser`: it loads the Better Auth user while resolving
a principal, because it exposes profile metadata on `principal.attributes`.

Membership IDs and roles must be non-empty strings of at most 128 characters. Malformed directory
records fail closed before role mapping or invitation recipient matching. Validated membership
records are copied before further directory lookups, so a mutable directory cache cannot alter
the mapper input or its corresponding authorization fact. User records are copied the same way:
`id`, `email`, and `emailVerified` are each read once, and principal attributes and email matching
use that copy. A missing user, or one whose `id` differs from the requested subject, is ineligible.

The authorization subject contains only canonical `type` and `id`. Profile metadata (`email`,
`emailVerified`, and `workspaceRole`) is available on `principal.attributes` for application use,
but is not supplied to Rolebook conditions: the member-role transaction fence does not protect
user profile changes. Policies that previously used these subject attributes must migrate to
explicit mapped roles or an application identity adapter that carries and transactionally checks
all additional authority facts. Check both allow and deny rules, including `exists` conditions,
when migrating. Email invitation matching still reloads and verifies the current email.

The application implements `BetterAuthDirectoryReader` using its authoritative Better Auth store or
server API. PostgreSQL deployments must configure
`createPostgresMembershipEligibilityFence()` from `@rolebook/sharing-postgres` against the actual
Better Auth member table and field mappings. It locks current organization-member rows inside each
sharing mutation transaction, closing the removal-vs-mutation race. If
`mapWorkspaceAssignments` is configured, also pass
`createPostgresWorkspaceRoleAuthorizationFactFence()` as
`revalidateAuthorizationFacts` when creating the sharing adapter. Use this package's exported
`BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT` as its `factType`, and map Better Auth's actual
member `id` and `role` columns. The fence locks the row and compares the preflight member ID and
role; a membership-only fence is insufficient after role mapping is enabled. A missing transaction
fact revalidator fails mapped management mutations closed.

The role mapper receives only a frozen canonical `{ type, id }` subject, explicit tenant ID, and a
frozen canonical Better Auth member record (`id`, `organizationId`, `userId`, and `role`). It never
receives user email, verification, name, arbitrary member properties, or other mutable user
attributes: the generated transaction fact fences the member row ID and role only. Keep every
mapper-visible authority input within that member/tenant boundary; use a separately fenced local
projection for any additional authorization source.

Better Auth stores a member's roles as one comma-separated string: a member holding two roles has
`role` equal to `"admin,member"`, and the adapter hands that string to the mapper, the authorization
fact, and `attributes.workspaceRole` unchanged. Match on the split list (`role.split(",")` contains
`"admin"`) rather than on equality or a substring: equality maps nothing for a multi-role member, and
`includes("admin")` also matches `superadmin`. The fence compares the whole stored string, so a
mapper cannot widen access this way, but it can silently map nothing.

The mapper must return an array. Each assignment is copied and then validated: it must target the
canonical subject, name a non-empty role of at most 128 characters, be scoped to the configured
workspace resource type with the explicit tenant ID, and use `appliesTo: "self"` or
`"descendants"`. Anything else throws `Workspace assignment mappings must target the canonical
subject and explicit tenant`, so a misconfigured mapper surfaces as an error instead of a silent
denial.

Invitation matching accepts only an eligible principal in this adapter's canonical form (the
configured subject type, a bounded subject ID, and a tenant scope equal to the explicit tenant) and
then rechecks current membership. For email-bound invitations, both the invitation address and the
verified Better Auth address must be non-empty and at most `MAX_INVITATION_EMAIL_LENGTH` (320)
characters.

Email-bound resource invitations match only a current organization member whose Better Auth email
is verified. The directory adapter's match is a preflight only: PostgreSQL deployments must also
configure `createPostgresEmailInvitationRecipientFence()` from `@rolebook/sharing-postgres` against
their local Better Auth `member` and `user` tables (including `emailVerified`'s physical column).
That fence locks the current member, email, and verification rows inside the sharing transaction.
An external Better Auth deployment accessed only through a remote API cannot provide that atomic
check, so email-bound acceptance fails closed unless the application supplies a database-local
fence; use subject-bound invitations there. Subject-bound invitations compare the immutable
provider user ID, are still tenant-membership-fenced at commit, and do not depend on email.

Organization member-removal hooks may invoke the exported cleanup handler, but hooks are not an
authorization mechanism: every sharing operation still checks current Better Auth membership.
Without cleanup, a removed member's resource memberships stay and apply again if the same user is
added back. `rolebook(kit)` from `@rolebook/better-auth` wires this handler by default: after
`/organization/remove-member` and `/organization/leave` it revokes the user's direct resource
memberships (`removeMemberAccess()`). Without that plugin, pass your own revocation to
`onMemberRemoved` from the organization plugin's `afterRemoveMember` hook, and handle
`/organization/leave`, which does not call that hook.
`createBetterAuthMemberRemovedHandler()` requires bounded, non-empty organization and user IDs and
forwards a frozen `{ organizationId, userId }` event; a malformed hook event rejects without
invoking cleanup.
