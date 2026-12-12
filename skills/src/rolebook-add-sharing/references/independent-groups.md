<!-- rolebook:requires sharing-postgres -->

# Independently administered groups

Use this pattern for flat groups in one tenant with [local accounts](identity.md#local-accounts).
It needs `@rolebook/sharing` and `@rolebook/sharing-postgres` 1.2.0 or later within the supported ranges.
The [club recipe](https://rolebook.dev/docs/recipes/independent-groups) shows the whole module.

## Choose who owns the group

1. Give each club its own resource ID under the server's tenant ID. A person can be an admin on one club and an ordinary member on another. Keep group roles scoped to the resource.
2. Agree on succession. A human owner can transfer before leaving. Another option is a tenant-eligible non-login service owner and several ordinary human admins. A team cannot own the club. Never make a service owner a runtime default.
3. For that option, provision the owner with its own subject type and stable ID in the local projection. Use the same `initializeResourceInTransaction` call as in [PostgreSQL storage](postgres.md), with the service as owner. Throw unless it returns `applied`. Keep setup and recovery in authorized server jobs with their own authenticated service identity. Never let a user request select or impersonate it.
4. Give the first humans `admin` via `grantRole` in the setup job. Record each approved grant with a stable key and keep the club private until setup succeeds. An admin can inherit the member's read permission and hold `manage_members`. Give invitation management only if the admission policy allows it. Reserve ownership transfer for the owner. Every human action runs as the person in the session.
5. Before disabling the service, provision an eligible replacement, switch new clubs to it and pause competing ownership changes. In a trusted job, enumerate the tenant's clubs from the application table. For each club, use `adapter.readAccess` with the configured `tenantId`, `resourceId` and `requiredEligibleSubjects: [service]`. Stop on missing evidence.
6. Where both fields of `snapshot.ownership.subject` match the old service, execute `transferOwnership` as that service. Set `to` to the new service's type and ID and use a stable key per transfer. Check each result and repeat the inventory to verify no old ownership remains. Losing eligibility strands owner-only operations. Recovery requires restoring the old owner's eligibility for an authorized handover. Never edit owner rows or rerun initialization to replace an owner.

## Enforce application rules on every write path

Use the checked `createPgExecutor` pool and the original local adapter options. Set `allowLeave: true` in the club definition if members can leave. Use the same Sharing instance, adapter and `local.projection` for [membership transactions](https://rolebook.dev/docs/sharing-postgres/membership-transactions).

```ts file=authz/club-memberships.ts
import type { ResourceSharing, SharingResourceConfigurations } from "@rolebook/sharing";
import {
  createPostgresAuthorizedKeyReader, createPostgresMembershipWriter,
  type createPostgresLocalIdentityAdapter, type PostgresSharingAdapter,
} from "@rolebook/sharing-postgres";

declare const sharing: ResourceSharing<SharingResourceConfigurations>;
declare const adapter: PostgresSharingAdapter;
declare const local: ReturnType<typeof createPostgresLocalIdentityAdapter>;
// Use the same configured tenant as the local identity adapter.
declare const serverTenantId: string;
const writer = createPostgresMembershipWriter({ sharing, adapter, projection: local.projection });
const reader = createPostgresAuthorizedKeyReader({ sharing, adapter });

export async function leaveClub(session: { userId: string },
                                clubId: string, idempotencyKey: string) {
  return writer.execute({
    context: { tenantId: serverTenantId, actor: { type: "user", id: session.userId } },
    operation: "leave-club", payload: { clubId },
    command: { kind: "leave", resource: { type: "club", id: clubId }, idempotencyKey },
  }, async tx => {
    if (!(await tx.apply()).ok) return;
    const saved = tx.payload as { clubId: string };
    const remaining = await tx.query(
      `SELECT 1 FROM app.club_rolebook_member m
       JOIN app.identity_projection p
         ON p.tenant_id = m.tenant_id AND p.subject_type = m.subject_type AND p.id = m.subject_id
       WHERE m.tenant_id = $1 AND m.resource_id = $2 AND m.subject_type = 'user'
         AND m.role = 'admin' AND m.expires_at IS NULL AND p.eligible AND p.expires_at IS NULL
       LIMIT 1 FOR SHARE OF p`,
      [tx.context.tenantId, saved.clubId],
    );
    if (remaining.rowCount !== 1) throw new Error("Appoint another admin first");
  });
}

export async function joinedClubs(session: { userId: string }) {
  return reader.read({
    context: { tenantId: serverTenantId, actor: { type: "user", id: session.userId } },
    type: "club", action: "read", directMembershipOnly: true,
  }, async tx => (await tx.query(
    "SELECT id, name FROM app.club WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY name, id",
    [tx.context.tenantId, tx.resourceIds],
  )).rows);
}
```

- Adapt the table names to the trusted schema and prefix. This example uses text IDs, prefix `club` and a minimum of one eligible, nonexpiring direct human admin. Use the same check after `changeRole` and `revokeMember`. Follow the [account change example](https://rolebook.dev/docs/recipes/independent-groups#protect-clubs-during-bans-and-account-deletion). Lock affected clubs in ID order, update the profile and projection, then check every affected roster in the same serializable transaction. Throw to roll back the entire change if any club loses its last eligible admin. Close generic endpoints that bypass it. A `leave` never takes a subject.
- To approve a request, bind the applicant from the saved request and run `grantRole` as the reviewing admin. Conditionally update the pending request for the same tenant, club, applicant and request ID in the writer callback. For a link that creates a pending request, the reviewing admin remains the actor.
- For immediate admission through a reusable link, the signed-in redeemer is the subject. Load the issuing admin from the trusted link record and run `grantRole` for `member` as that admin so the writer checks their current eligibility and grant authority. Never substitute the service owner or take the actor from the redeemer. Rate-limit attempts. Once the grant succeeds inside the callback, conditionally decrement a positive use count in the same transaction. Match the tenant, club, issuer, link ID and digest, check expiry and revocation and require exactly one changed row. Bind the applicant and link ID to the payload. Keep raw tokens out of payloads and logs.
- Bind every application input to the operation and replay payload. Use `tx.context` and `tx.payload` on retries, apply exactly one membership command as shown above, and throw if a required SQL change affects anything other than one row. Send notifications only after the outer result confirms success. An exact replay skips the callback.
- For joined clubs, require a live direct membership and a successful read decision. Ownership alone, public access and tenant roles do not qualify. Apply both predicates even with no keys. For a native UUID club ID, set `resourceSqlType: "uuid"` and use `id = ANY($2::uuid[])`. Wait for the reader to resolve. More than 2,000 candidates fails the read.

## Prove the boundaries

Test a cross-club approval, a stale request, a replay and two admins leaving concurrently. Race a ban against the other admin leaving. Verify one eligible admin remains, a refused ban or deletion rolls back the profile and projection, and a refused grant consumes no request or link use. Check that demoted or banned issuers cannot admit new members through old links. Verify a former member with another read grant disappears from Joined. Exercise service rotation before disabling the old identity.

<!-- /rolebook:requires -->
