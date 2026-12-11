The provider directory examples require separate page identity evidence for listing. Follow the list-route conditions in `SKILL.md`.

<!-- rolebook:requires sharing-postgres -->

## Local accounts

Use this recipe for individual accounts in one PostgreSQL tenant, including apps that use a provider only for authentication. Check that `@rolebook/sharing-postgres` and `@rolebook/sharing` are at least 1.2.0 within the supported ranges. See the [complete setup](https://rolebook.dev/docs/sharing-postgres#local-accounts).

1. Choose one stable `serverTenantId` in server configuration. Use it for resource rows, identity rows and the authenticated session's `tenantId`. Derive the actor from server authentication. A trusted job may use a non-login service principal. Never accept either value from the request body.
2. Maintain the [complete identity row](https://rolebook.dev/docs/sharing-postgres/protected-updates#complete-local-identity-authority) keyed by tenant, subject type and ID. The app owns provisioning and status. Update it in the account transaction, advancing `revision` on every authority change, including the first or last group or role. Store the earliest expiry across all facts in `expires_at`, or null for no expiry. Eligibility alone grants no role. Use empty arrays for absent assignments and groups.
3. In the storage module import `createPostgresLocalIdentityAdapter` from `@rolebook/sharing-postgres`. Construct `const local = createPostgresLocalIdentityAdapter({ executor, tenantId: serverTenantId, table: ["app", "identity_projection"] })` once. Adapt the table name to the app.
4. Keep the resource and migrations in `postgres.md`. Replace its adapter declaration with `export const projectAdapter = createPostgresSharingAdapter({ ...local.adapterOptions, resource: projectResource })` and export `const identity = local.source`. These options bind the projection, eligibility reader, locking fence and authorization fact check. Pass that exact identity to `createProjectSharing(projectAdapter, identity)` without wrapping it.
5. Issue subject invitations only. Test an eligible human accepting their own invitation, a service with the same ID failing to accept it, and a banned account losing access. Matching requires the exact tenant, subject type and ID. This adapter declines email invitations. Those need separate verified email matching and a transactional fence.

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
