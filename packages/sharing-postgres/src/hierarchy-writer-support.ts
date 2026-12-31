import type { ResourceRef } from "@rolebook/core";
/**
 * Shared PostgreSQL machinery of the held hierarchy command facade and the enrolled membership
 * writers (one implementation, no parallel semantics): the common real-clock seal and the DS-5.3/5.4
 * bounded actor-evidence scan over EVERY family of the persisted profile registry.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	DelegationUnavailableError,
	type HierarchyRef,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import { asString } from "./rows.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";

const SEAL_SQL = `WITH seal AS MATERIALIZED (SELECT clock_timestamp() AS at)
SELECT seal.at AS sealed_at,
 $2::double precision IS NULL OR seal.at < transaction_timestamp() + ($2 * interval '1 millisecond') AS within_lifetime,
 NOT EXISTS (SELECT 1 FROM unnest($1::text[]) AS expiry(at) WHERE expiry.at::timestamptz <= seal.at) AS unexpired
FROM seal`;

/** Graph control has dependency deadlines but no separate command lifetime. */
export async function postgresSealValid(
	tx: ParameterizedSqlExecutor,
	expiries: readonly string[],
	maxLifetimeMs: number | null,
): Promise<boolean> {
	const result = await tx.query<SqlRow>(SEAL_SQL, [[...expiries], maxLifetimeMs]);
	const row = result.rows[0];
	return result.rows.length === 1 && row?.within_lifetime === true && row.unexpired === true;
}

/** The common seal: the advancing clock, within the lifetime, before every relied expiry. */
export async function postgresSeal(
	tx: ParameterizedSqlExecutor,
	expiries: readonly string[],
	maxLifetimeMs: number,
): Promise<void> {
	if (!(await postgresSealValid(tx, expiries, maxLifetimeMs)))
		throw new ConsistencyUnavailableError("dependency_unavailable");
}

export interface PostgresActorRows {
	readonly complete: boolean;
	readonly memberships: {
		type: string;
		scope: HierarchyRef;
		subject: ResourceRef;
		role: string;
		expiresAt?: string;
	}[];
	readonly ownedTypes: string[];
}

/**
 * DS-5.3/5.4: live rows of the exact principal pairs in every family the profile registry names
 * (through its PERSISTED schema), at most `limit` rows in total; one direct-actor owner probe per
 * family. `families`, when given, must each be registered (the facade's one-to-one comparison ran).
 */
export async function postgresActorRows(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly principals: readonly ResourceRef[];
		readonly evaluatedAt: string;
		readonly limit: number;
		readonly families?: readonly {
			readonly sharingTablePrefix: string;
			readonly resourceType: string;
		}[];
	},
): Promise<PostgresActorRows> {
	const registry = await tx.query<SqlRow>(
		`SELECT sharing_table_prefix, resource_type, sharing_schema FROM ${quoteIdentifier(tables.descriptorProfile)} WHERE profile_id = $1 ORDER BY sharing_table_prefix`,
		[tables.profileId],
	);
	const registered = new Map<string, { readonly schema: string; readonly type: string }>();
	for (const row of registry.rows) {
		const prefix = asString(row.sharing_table_prefix);
		const schema = asString(row.sharing_schema);
		const type = asString(row.resource_type);
		if (!prefix || !schema || !type || registered.has(prefix))
			throw new DelegationUnavailableError("evidence_incomplete");
		registered.set(prefix, { schema, type });
	}
	const families =
		input.families ??
		[...registered].map(([sharingTablePrefix, value]) => ({
			sharingTablePrefix,
			resourceType: value.type,
		}));
	const pairs = JSON.stringify(input.principals.map((principal) => [principal.type, principal.id]));
	const memberships: PostgresActorRows["memberships"] = [];
	const ownedTypes: string[] = [];
	for (const family of families) {
		const found = registered.get(family.sharingTablePrefix);
		if (!found || found.type !== family.resourceType)
			throw new DelegationUnavailableError("evidence_incomplete");
		const type = family.resourceType;
		const prefix = family.sharingTablePrefix;
		const member = quoteIdentifier([found.schema, `${prefix}_rolebook_member`]);
		const owner = quoteIdentifier([found.schema, `${prefix}_rolebook_owner`]);
		const remaining = input.limit - memberships.length;
		if (remaining > 0) {
			const rows = await tx.query<SqlRow>(
				`SELECT resource_id::text AS resource_id, subject_type, subject_id, role,
  to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
FROM ${member}
WHERE tenant_id = $1
  AND (subject_type, subject_id) IN (SELECT pair->>0, pair->>1 FROM json_array_elements($2::text::json) AS pair)
  AND (expires_at IS NULL OR expires_at > $3::timestamptz)
ORDER BY resource_id, subject_type, subject_id LIMIT $4`,
				[input.tenantId, pairs, input.evaluatedAt, remaining],
			);
			for (const row of rows.rows) {
				const id = asString(row.resource_id);
				const subjectType = asString(row.subject_type);
				const subjectId = asString(row.subject_id);
				const role = asString(row.role);
				const expires = row.expires_at;
				if (!id || !subjectType || !subjectId || role === undefined)
					throw new DelegationUnavailableError("evidence_incomplete");
				if (expires !== null && typeof expires !== "string")
					throw new DelegationUnavailableError("evidence_incomplete");
				memberships.push({
					type,
					scope: { type, id },
					subject: { type: subjectType, id: subjectId },
					role,
					...(typeof expires === "string" ? { expiresAt: expires } : {}),
				});
			}
		}
		const owned = await tx.query<SqlRow>(
			`SELECT 1 AS owned FROM ${owner} WHERE tenant_id = $1 AND subject_type = $2 AND subject_id = $3 LIMIT 1`,
			[input.tenantId, input.actor.type, input.actor.id],
		);
		if (owned.rows.length > 0 && !ownedTypes.includes(type)) ownedTypes.push(type);
	}
	return { memberships, ownedTypes, complete: memberships.length < input.limit };
}
