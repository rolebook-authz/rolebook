None of these adapters supplies the page identity evidence a listing needs (`capturePagePrincipal`, `resolvePagePrincipal`, or resolving exclusively from a projection named in `pageIdentity`). Authorization, commands, and invitations work with them; `listAccessible()` answers `AccessListingUnavailableError` (`identity_evidence_missing`). The skill adds the list route only under the condition in `SKILL.md`.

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
