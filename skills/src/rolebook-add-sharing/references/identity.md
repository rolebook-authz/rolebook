The provider directory examples require separate page identity evidence for listing. Follow the list-route conditions in `SKILL.md`.

<!-- rolebook:requires sharing-postgres -->

## Local accounts

Use this recipe for individual accounts in one PostgreSQL tenant, including apps that use a provider only for authentication. Use `@rolebook/sharing-postgres` `>=1.3.1 <2.0.0` with `@rolebook/sharing` 2.x. See the [complete setup](https://rolebook.dev/docs/sharing-postgres#local-accounts).

1. Choose one stable `serverTenantId` in server configuration. Use it for resource rows, identity rows and the authenticated session's `tenantId`. Derive the actor from server authentication. A trusted job may use a non-login service principal. Never accept either value from the request body.
2. Use `createPostgresLocalIdentityLifecycle` from `@rolebook/sharing-postgres` with the same table and tenant as the adapter. Follow [Keep accounts in sync](https://rolebook.dev/docs/sharing-postgres#keep-accounts-in-sync). On the profile transaction, use `provisionInTransaction` at sign-up, `setEligibilityInTransaction` on ban or unban, `setTenantRoleInTransaction` for tenant roles and `removeInTransaction` only after successful erasure. For a tenant role, declare its scope as `tenant` and include the tenant in the resource's policy and trusted ancestry. Other writers must also advance the [complete identity row](https://rolebook.dev/docs/sharing-postgres/protected-updates#complete-local-identity-authority) revision and maintain the earliest expiry across all facts.
3. In the storage module import `createPostgresLocalIdentityAdapter` from `@rolebook/sharing-postgres`. Construct `const local = createPostgresLocalIdentityAdapter({ executor, tenantId: serverTenantId, table: ["app", "identity_projection"] })` once. Adapt the table name to the app.
4. Keep the resource and migrations in `postgres.md`. Replace its adapter declaration with `export const projectAdapter = createPostgresSharingAdapter({ ...local.adapterOptions, resource: projectResource })` and export `const identity = local.source`. These options bind the projection, eligibility reader, locking fence and authorization fact check. Pass that exact identity to `createProjectSharing(projectAdapter, identity)` without wrapping it.
5. Issue subject invitations only. Test an eligible human accepting their own invitation, a service with the same ID failing to accept it, and a banned account losing access. Matching requires the exact tenant, subject type and ID. This adapter declines email invitations. Those need separate verified email matching and a transactional fence.

### Permanent account deletion

Use this sequence only for fixed, flat local accounts. For a temporary ban, disable eligibility and stop there.

1. Before disabling sign-in, use `createOwnerInventory` from `@rolebook/sharing` in a privileged server job. [Transfer ownership](https://rolebook.dev/docs/recipes/owner-handover) while the owner can still act. Check every resource type in each tenant and confirm the inventory is empty.
2. Stop writes, invitations and queued retries for this account. Disable eligibility and commit. Keep the disabled projection row in place.
3. In a trusted maintenance job, call `erasePostgresLocalUser({ sharing, tenantId, userId })` from `@rolebook/sharing-postgres` with the original Sharing instance covering every resource type. Follow the [erasure requirements](https://rolebook.dev/docs/sharing-postgres#erase-a-local-users-sharing-data). Never expose the job as a user route. An error leaves the account disabled. Resolve the cause and retry with the same identifiers.
4. Only after success, remove the profile and projection together. Never reuse the ID. Reconcile external records separately. Test rollback, retry and isolation from a second tenant with the same user ID.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-better-auth -->

## Better Auth

The app implements the directory reader. Every lookup takes an explicit organization id. Emit no workspace assignment unless the user configures `mapWorkspaceAssignments`. Role mapping needs its fact fence. Invitations are subject-bound: `{ type: "subject" }` only.

```ts
import { createBetterAuthIdentityAdapter } from "@rolebook/sharing-better-auth";

// betterAuthDirectory reads Better Auth's member and user records by explicit organization and user id.
export const identity = createBetterAuthIdentityAdapter({ directory: betterAuthDirectory });
```

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-clerk -->

## Clerk

Build the directory with `createClerkBackendDirectoryReader()`. Every lookup takes an explicit organization id. Emit no workspace assignment unless the user configures `mapWorkspaceAssignments`. Role mapping needs its fact fence. Invitations are subject-bound: `{ type: "subject" }` only.

```ts
import { createClerkIdentityAdapter } from "@rolebook/sharing-clerk";

// clerkDirectory is createClerkBackendDirectoryReader(createClerkClient({ secretKey })).
export const identity = createClerkIdentityAdapter({ directory: clerkDirectory });
```

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-workos -->

## WorkOS

Build the directory with `createWorkOSDirectoryReader()`. Every lookup takes an explicit organization id. Emit no workspace assignment unless the user configures `mapWorkspaceAssignments`. Role mapping needs its fact fence. Invitations are subject-bound: `{ type: "subject" }` only.

```ts
import { createWorkOSIdentityAdapter } from "@rolebook/sharing-workos";

// workosDirectory is createWorkOSDirectoryReader(new WorkOS(apiKey)).
export const identity = createWorkOSIdentityAdapter({ directory: workosDirectory });
```

<!-- /rolebook:requires -->
