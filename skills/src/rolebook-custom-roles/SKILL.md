---
name: rolebook-custom-roles
description: "Moves an app that uses Rolebook Sharing to versioned policies stored in its own database, so operators can save, preview, and publish policy changes and define custom member roles per tenant within a fixed template. Use when the user wants roles that differ per customer or workspace, a custom role such as an editor who may only edit drafts, policy changes without a redeploy, a preview of who gains or loses access before publishing, or a record of policy versions."
license: Apache-2.0
compatibility: "TypeScript apps using Rolebook Sharing with a supported storage adapter (Node 24+ or Bun 1.4+)."
---

# Add custom roles

Store the policy in the app's database with `createVersionedSharing()`, fence every sharing write on the active version, and give operators routes to publish policy versions and define custom roles per tenant.

<!-- rolebook:requirements -->

## Check the starting point

1. Confirm `rolebook-add-sharing` is done: a module creates `sharing` once at startup, and the routes authorize through it.
2. If it is not, run `rolebook-add-sharing` first and stop.
3. Find the storage adapter the module uses.

<!-- rolebook:requires sharing-postgres -->

If it is the PostgreSQL adapter, follow `references/postgres.md`.

<!-- /rolebook:requires -->

<!-- rolebook:requires sharing-sqlite -->

If it is the SQLite adapter, follow `references/sqlite.md`.

<!-- /rolebook:requires -->

Any other adapter: stop. Versioned sharing needs an adapter that reports `policyFence: "enforced"`.

## Agree the model with the user

1. Explain who may change policy. Whoever can call `policies` or `customRoles` can change every tenant's access, and Rolebook records the actor but does not authorize it.
2. Ask who the app's operators are and how the app recognises one. Tenant users never reach these routes, not even a tenant's own admin.
3. If the user wants tenant admins to define their own roles, stop. Say that the operator routes must stay with the app's operators, and that a tenant admin can ask an operator.
4. Explain the template. A custom role is a label `custom:<name>` for one resource type. It names a static member role (for example `editor`) as its template and may only narrow it: an allow must be held by the template, and the template's denies are carried over.
5. Propose the first custom roles, each with its template and rules, for example `custom:draft_editor` on `editor` that may update only drafts.
6. Explain the seed. On an empty store the code policy becomes the active version, generation `1`. After that the stored version wins: a change to the policy file takes effect only when it is saved as a draft and published.
7. Show the proposal and get a yes. Write nothing before the yes.

## Fence the storage

Follow the storage reference.

1. Add the policy-store migrations next to the sharing migrations and run them on every deploy.
2. Build every adapter with `fencePolicy` from the same `tablePrefix` as the store. The store and the sharing tables are in one database.
3. A fenced adapter refuses every write that does not carry the expected policy, and only `createVersionedSharing()` sends it. Ship the fenced adapter and the module change below in the same deploy.

## Switch the module

Follow `references/module.md`.

1. Replace `createSharing()` with `createVersionedSharing()`, passing the same definition, identity, keys, and the policy store. It returns a promise: await it once at startup.
2. It refuses to start with `ADAPTER_NOT_FENCED` when an adapter has no policy fence. Do not work around it.
3. Log `onSeedDrift`, which fires once when the stored policy differs from the code policy.
4. Existing routes keep calling `sharing.forTenant()`.
5. Map `PolicyUnavailableError` from `authorize()` and the other reads to 503 and alert on it. `execute()` answers `POLICY_UNAVAILABLE` instead of throwing.
6. On `POLICY_GENERATION_CHANGED` or `TENANT_ROLES_CHANGED`, nothing was written. The client retries with the same idempotency key.
7. Before the first publish and the first custom role, every process that writes sharing state must run this build. A process left on an unfenced adapter can commit under a superseded policy, and nothing detects it. Ask the user to confirm that the deploy has finished everywhere.

## Add the operator routes

Follow `references/operator.md`.

1. Every route first runs the app's operator check. A caller that fails it gets 404.
2. The actor recorded is the operator, from the session.
3. Publishing is three steps, and the operator sees each one: save a draft with `policies.saveDraft()`, review it with `policies.diff()`, `policies.previewImpact()`, and `policies.previewCustomRoles()`, then publish with `policies.publish()` and the generation the operator reviewed.
4. `GENERATION_CONFLICT` means someone published in between. Review again; never retry with a newer generation without a review.
5. Custom roles use `customRoles.list()`, `customRoles.define()`, and `customRoles.remove()` with the revision from the last list. `REVISION_CONFLICT` means another change came first: list again.
6. `CEILING_EXCEEDED` names the permissions the template does not hold. Show them; never widen the template to make a role fit without the user's yes.
7. A removed name is retired and cannot be reused (`CUSTOM_ROLE_NAME_RETIRED`).
8. Tell the operator that writes use a new version at once, while reads on other instances may use the previous one for up to `refreshIntervalMs` (5 seconds by default).

## Accept custom labels in the sharing routes

1. Where `rolebook-add-sharing` parsed `role` as `editor` or `viewer`, also accept a string that matches `CUSTOM_ROLE_LABEL`, as `references/operator.md` shows.
2. A label the tenant has not defined, or one that is unavailable, answers `ROLE_NOT_ALLOWED`.
3. A membership whose custom role becomes unavailable (removed, above a narrowed template) fails closed. `describeAccess()` lists it with `roleUnavailable: true`; only the owner can change or revoke it.

## Test it

Follow `references/testing.md`.

1. A custom role within its template is defined, granted, and decides as written.
2. A custom role above its template answers `CEILING_EXCEEDED`.
3. Another tenant's grant of that label answers `ROLE_NOT_ALLOWED`.
4. A published draft takes effect, and a publish with an old generation answers `GENERATION_CONFLICT`.
5. Every operator route answers 404 to a tenant user.

## Check your work

1. No tenant user can reach `policies` or `customRoles`.
2. Every adapter is built with `fencePolicy`, from the same `tablePrefix` and database as the store.
3. The policy-store migrations run on every deploy with the sharing migrations.
4. Every writer ran the fenced build before the first publish or custom role.
5. Publishing always follows a review the operator saw, with the generation from that review.
6. `PolicyUnavailableError` maps to 503 and is never caught as an allow.
