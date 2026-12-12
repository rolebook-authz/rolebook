import { randomUUID } from "node:crypto";
import { type ResourceSharing, type SharingResourceConfigurations } from "@rolebook/sharing";
import { getStaticTransactionRuntime } from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import { admitPostgresGroupGraph } from "./group-graph-fence.js";
import { localAccountAuthority } from "./local-identity-adapter.js";
import { validLocalIdentityId } from "./local-identity-lifecycle.js";
import { postgresLocalProjectionRelation } from "./local-identity-projection.js";
import { captureOwnData, isCheckedPgExecutor } from "./pg-executor.js";
import { isPostgresJsExecutor } from "./postgres-js-executor.js";
import { type SerializablePostgresTransaction, withSerializableRetry } from "./sql.js";
import {
	canonicalPostgresId,
	flatWriterBarrier,
	type PostgresAdapterContext,
	replayActorDigest,
	validPostgresId,
} from "./statements.js";

// Identifiers in these fragments are fixed here or captured and quoted by the adapter.
// The extra C comparisons keep a case-insensitive installation from widening a deletion.
function user(prefix: string) {
	return `(${prefix}_type COLLATE "C" = 'user' AND ${prefix}_id COLLATE "C" = $2)`;
}
const sender = user("created_by");
const subject = user("subject");
const actor = user("actor");
const invitation = `(${sender} OR ${user("recipient_subject")} OR ${user("consumed_by")})`;
const revoker = user("revoked_by");

async function eraseFamily(
	tx: SerializablePostgresTransaction,
	db: PostgresAdapterContext,
	tenantId: string,
	userId: string,
	pseudonym: string,
) {
	const {
		ownerTable,
		memberTable,
		invitationTable,
		auditTable,
		idempotencyTable,
		resourceTable,
		tenantColumn,
		idColumn,
		revisionColumn,
		revisionFloorTable,
	} = db;
	const tenant = (column: string) =>
		`${column} = $1 AND ${column}::text COLLATE "C" = ($1::${db.tenantSqlType})::text`;
	const scope = tenant("tenant_id");
	const params = [tenantId, userId];
	const digest = replayActorDigest(tenantId, { type: "user", id: userId });
	// Never infer a legacy actor from a reused key, or guess who controls an email address.
	const check = await tx.query(
		`SELECT
  EXISTS (SELECT 1 FROM ${ownerTable} WHERE ${scope} AND ${subject}) AS owns,
  EXISTS (SELECT 1 FROM ${idempotencyTable} WHERE ${scope}
    AND (actor_digest IS NULL OR actor_digest COLLATE "C" !~ '^sha256:[0-9a-f]{64}$')) AS unknown_actor,
  EXISTS (SELECT 1 FROM ${invitationTable} WHERE ${scope}
    AND recipient_email IS NOT NULL AND ${invitation} IS NOT TRUE) AS unknown_recipient`,
		params,
	);
	const proof = check.rows[0];
	if (proof?.owns !== false) throw new Error("Transfer ownership before erasure");
	if (proof.unknown_actor !== false)
		throw new Error("Unattributed mutation retry records prevent erasure");
	if (proof.unknown_recipient !== false)
		throw new Error("Unresolved email invitations prevent erasure");

	// The two writes to each table have disjoint predicates. Count a resource only once,
	// including when the same person was both a member and the creator of other grants.
	const changes = await tx.query(
		`WITH
  memberships AS (DELETE FROM ${memberTable} WHERE ${scope} AND ${subject} RETURNING resource_id),
  grants AS (UPDATE ${memberTable} SET created_by_type = 'erased', created_by_id = $3
    WHERE ${scope} AND ${sender} AND ${subject} IS NOT TRUE RETURNING resource_id),
  owners AS (UPDATE ${ownerTable} SET created_by_type = 'erased', created_by_id = $3
    WHERE ${scope} AND ${sender} RETURNING resource_id),
  invitations AS (DELETE FROM ${invitationTable} WHERE ${scope} AND ${invitation} RETURNING resource_id),
  revocations AS (UPDATE ${invitationTable} SET revoked_by_type = 'erased', revoked_by_id = $3
    WHERE ${scope} AND ${revoker} AND ${invitation} IS NOT TRUE RETURNING resource_id),
  touched AS (
    SELECT resource_id FROM memberships UNION SELECT resource_id FROM grants
    UNION SELECT resource_id FROM owners UNION SELECT resource_id FROM invitations
    UNION SELECT resource_id FROM revocations
  ),
  revised AS (
    UPDATE ${resourceTable} AS r SET ${revisionColumn} = GREATEST(r.${revisionColumn}, (
      SELECT f.sharing_revision FROM ${revisionFloorTable} AS f
      WHERE ${tenant("f.tenant_id")} AND f.resource_id = r.${idColumn})) + 1
    FROM touched AS t WHERE ${tenant(`r.${tenantColumn}`)} AND r.${idColumn} = t.resource_id
      AND r.${idColumn}::text COLLATE "C" = t.resource_id::text
      AND EXISTS (SELECT 1 FROM ${ownerTable} AS o WHERE ${tenant("o.tenant_id")}
        AND o.resource_id = t.resource_id AND o.resource_id::text COLLATE "C" = t.resource_id::text)
    RETURNING r.${idColumn} AS resource_id, r.${revisionColumn} AS revision
  ),
  raised AS (
    INSERT INTO ${revisionFloorTable} AS stored (tenant_id, resource_id, sharing_revision)
    SELECT $1, resource_id, revision FROM revised
    ON CONFLICT (tenant_id, resource_id) DO UPDATE SET sharing_revision = EXCLUDED.sharing_revision
    WHERE stored.tenant_id::text COLLATE "C" = EXCLUDED.tenant_id::text
      AND stored.resource_id::text COLLATE "C" = EXCLUDED.resource_id::text
      AND stored.sharing_revision < EXCLUDED.sharing_revision
    RETURNING resource_id
  )
  SELECT (SELECT count(*) FROM raised) = (SELECT count(*) FROM touched) AS complete`,
		[...params, pseudonym],
	);
	if (changes.rows[0]?.complete !== true) throw new Error("Incomplete sharing revision update");

	await tx.query(
		`DELETE FROM ${idempotencyTable} WHERE ${scope} AND actor_digest COLLATE "C" = $2`,
		[tenantId, digest],
	);
	await tx.query(
		`UPDATE ${auditTable} SET
  actor_type = CASE WHEN ${actor} THEN 'erased' ELSE actor_type END,
  actor_id = CASE WHEN ${actor} THEN $3 ELSE actor_id END,
  subject_type = CASE WHEN ${subject} THEN 'erased' ELSE subject_type END,
  subject_id = CASE WHEN ${subject} THEN $3 ELSE subject_id END
WHERE ${scope} AND (${actor} OR ${subject})`,
		[...params, pseudonym],
	);

	// Detect a trigger suppressing a delete or rewrite. Even a late refusal rolls back every family.
	const remaining = await tx.query(
		`SELECT NOT EXISTS (
  SELECT 1 FROM ${ownerTable} WHERE ${scope} AND (${sender} OR ${subject})
  UNION ALL SELECT 1 FROM ${memberTable} WHERE ${scope} AND (${sender} OR ${subject})
  UNION ALL SELECT 1 FROM ${invitationTable} WHERE ${scope} AND (${invitation} OR ${revoker})
  UNION ALL SELECT 1 FROM ${idempotencyTable} WHERE ${scope} AND actor_digest COLLATE "C" = $3
  UNION ALL SELECT 1 FROM ${auditTable} WHERE ${scope} AND (${actor} OR ${subject})
) AS complete`,
		[...params, digest],
	);
	if (remaining.rows[0]?.complete !== true)
		throw new Error("Sharing references remain after erasure");
}

/** Trusted maintenance for a permanently disabled local user. Never expose as a tenant command. */
export async function erasePostgresLocalUser<T extends SharingResourceConfigurations>(input: {
	readonly sharing: ResourceSharing<T>;
	readonly tenantId: string;
	readonly userId: string;
}): Promise<void> {
	const request = captureOwnData(input, ["sharing", "tenantId", "userId"]);
	if (
		!request ||
		!validLocalIdentityId(request.tenantId) ||
		!validLocalIdentityId(request.userId) ||
		!request.sharing ||
		typeof request.sharing !== "object"
	)
		throw new TypeError("Invalid local user erasure request");
	const { sharing, tenantId, userId } = request;
	const access = getStaticTransactionRuntime(sharing)?.access;
	const local = access && localAccountAuthority(access.callbacks.identity);
	if (
		!access ||
		!local ||
		local.tenantId !== tenantId ||
		(!isCheckedPgExecutor(local.executor) && !isPostgresJsExecutor(local.executor))
	)
		throw new TypeError("Expected a pinned PostgreSQL local user and static Sharing instance");
	const table = postgresLocalProjectionRelation(local.projection.identity);
	const families = Object.entries(access.resources).map(([type, config]) => {
		const db = getPostgresAdapterAuthority(config.adapter as PostgresSharingAdapter);
		const { options, descriptor } = db;
		if (
			type !== descriptor.resourceType ||
			db.sql !== local.executor ||
			options.lockEligibleSubjects !== local.projection.lockEligibleSubjects ||
			options.revalidateAuthorizationFacts !== local.projection.revalidateAuthorizationFacts ||
			!validPostgresId(tenantId, db.tenantSqlType) ||
			canonicalPostgresId(tenantId, db.tenantSqlType) !== tenantId ||
			db.groupSubjectTypes.has("user") ||
			config.inheritance ||
			options.groupGraph ||
			options.fencePolicy ||
			options.governanceGate ||
			options.governanceBinding ||
			descriptor.governance ||
			descriptor.delegation ||
			options.lockInvitationRecipient ||
			options.beforeMutationSnapshot
		)
			throw new TypeError(
				"Expected flat resource adapters bound to the same local account authority",
			);
		return db;
	});
	if (!table || !families.length) throw new TypeError("Missing local erasure catalog");
	const pseudonym = randomUUID();
	await withSerializableRetry(local.executor, async (tx) => {
		// PostgreSQL errors if a policy would filter any query. This grants no RLS bypass.
		await tx.query("SET LOCAL row_security = off");
		for (const db of families) await flatWriterBarrier(db, tx, [tenantId]);
		for (const db of families) await admitPostgresGroupGraph(db, tx, tenantId);
		const account = await tx.query(
			`SELECT eligible FROM ${table}
WHERE tenant_id = $1 AND subject_type = 'user' AND id = $2
  AND tenant_id COLLATE "C" = $1 AND subject_type COLLATE "C" = 'user' AND id COLLATE "C" = $2
FOR UPDATE`,
			[tenantId, userId],
		);
		if (account.rows.length !== 1 || account.rows[0]?.eligible !== false)
			throw new Error("Disable the local user before erasure");
		for (const db of families) await eraseFamily(tx, db, tenantId, userId, pseudonym);
	});
}
