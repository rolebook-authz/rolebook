import { prepareAssignments, type ResourceRef, trustedResource } from "@rolebook/core";
import { MAX_POLICY_COUNTER, parseCounter, validOpaqueId } from "@rolebook/sharing";
import { PostgresSharingRowError } from "./errors.js";
import { type QualifiedIdentifier, quoteIdentifier } from "./schema.js";
import {
	isSerializableTransactionRegistered,
	markSerializableTransactionRollbackOnly,
	type SerializablePostgresTransaction,
} from "./sql.js";

// Keep the primary-key lookup and require byte equality even on a case-insensitive column.
const KEY = `(tenant_id, subject_type, id) = ($1, $2, $3)
 AND (tenant_id COLLATE "C", subject_type COLLATE "C", id COLLATE "C") = ($1, $2, $3)`;

// Reject IDs the driver cannot encode as PostgreSQL text without losing identity.
export function validLocalIdentityId(value: unknown): value is string {
	return validOpaqueId(value) && !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

// A caller catching a rejected helper must not accidentally commit just the profile
// change. External ORM transactions own their rollback behavior.
async function write(tx: SerializablePostgresTransaction, operation: () => Promise<boolean>) {
	try {
		return await operation();
	} catch (error) {
		if (isSerializableTransactionRegistered(tx)) markSerializableTransactionRollbackOnly(tx, error);
		throw error;
	}
}

/**
 * Write the local projection in the caller's SERIALIZABLE transaction. Let errors
 * escape the transaction so the application write and projection roll back together.
 */
export function createPostgresLocalIdentityLifecycle(options: {
	readonly table: QualifiedIdentifier;
	readonly tenantId: string;
}) {
	const { tenantId } = options;
	if (!validLocalIdentityId(tenantId)) throw new TypeError("Invalid local identity tenant ID");
	const table = quoteIdentifier(options.table);

	function key(subject: ResourceRef) {
		const { type, id } = trustedResource(subject).ref;
		if (!validLocalIdentityId(id)) throw new TypeError("Invalid local identity subject ID");
		return [tenantId, type, id] as const;
	}

	// Lock the same row the projection fences FOR SHARE. Only the requested bit and
	// the exact bigint counter cross the driver boundary, never the existing JSON.
	async function lock(
		tx: SerializablePostgresTransaction,
		values: ReturnType<typeof key>,
		assignment?: string,
	) {
		const state =
			assignment === undefined ? "eligible" : "assignments @> jsonb_build_array($4::text::jsonb)";
		const { rows } = await tx.query(
			`SELECT revision::text AS revision, ${state} AS present
 FROM ${table} WHERE ${KEY} AND eligible IS NOT NULL
 AND jsonb_typeof(assignments) = 'array' AND jsonb_typeof(groups) = 'array'
 AND jsonb_typeof(attributes) = 'object' FOR UPDATE`,
			assignment === undefined ? values : [...values, assignment],
		);
		const row = rows[0];
		const revision = parseCounter(row?.revision);
		if (rows.length !== 1 || typeof row?.present !== "boolean" || revision === undefined)
			throw new PostgresSharingRowError(table, "Missing or invalid local identity projection");
		return { present: row.present, revision };
	}

	async function set(
		tx: SerializablePostgresTransaction,
		values: ReturnType<typeof key>,
		enabled: boolean,
		assignment?: string,
	): Promise<boolean> {
		if (typeof enabled !== "boolean") throw new TypeError("Expected a boolean identity state");
		const { present, revision } = await lock(tx, values, assignment);
		if (present === enabled) return false;
		if (revision === MAX_POLICY_COUNTER) throw new RangeError("Local identity revision exhausted");

		// JSONB containment matches the complete grant even with additional metadata.
		// Keep every nonmatching entry in its original position relative to the others.
		const change =
			assignment === undefined
				? "eligible = $4"
				: enabled
					? "assignments = assignments || jsonb_build_array($4::text::jsonb)"
					: `assignments = (SELECT COALESCE(jsonb_agg(item ORDER BY ord), '[]'::jsonb)
 FROM jsonb_array_elements(assignments) WITH ORDINALITY AS entries(item, ord)
 WHERE NOT (item @> $4::text::jsonb))`;
		const result = await tx.query(
			`UPDATE ${table} SET ${change}, revision = revision + 1 WHERE ${KEY} AND revision = $5`,
			[...values, assignment ?? enabled, revision.toString()],
		);
		if (result.rowCount !== 1) throw new Error("Local identity update failed");
		return true;
	}

	return Object.freeze({
		async provisionInTransaction(
			tx: SerializablePostgresTransaction,
			subject: ResourceRef,
		): Promise<boolean> {
			return write(tx, async () => {
				const values = key(subject);
				const result = await tx.query(
					`INSERT INTO ${table}
 (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
 VALUES ($1, $2, $3, TRUE, 1, '[]', '[]', '{}', NULL)
 ON CONFLICT (tenant_id, subject_type, id) DO NOTHING`,
					values,
				);
				if (result.rowCount === 1) return true;
				await lock(tx, values);
				return false;
			});
		},
		async setEligibilityInTransaction(
			tx: SerializablePostgresTransaction,
			subject: ResourceRef,
			eligible: boolean,
		): Promise<boolean> {
			return write(tx, () => set(tx, key(subject), eligible));
		},
		async setTenantRoleInTransaction(
			tx: SerializablePostgresTransaction,
			subject: ResourceRef,
			role: string,
			granted: boolean,
		): Promise<boolean> {
			return write(tx, () => {
				const values = key(subject);
				const assignment = prepareAssignments([
					{
						subject: { type: values[1], id: values[2] },
						role,
						scope: { resource: { type: "tenant", id: tenantId }, appliesTo: "descendants" },
					},
				])?.[0];
				if (!assignment) throw new TypeError("Invalid tenant role");
				return set(tx, values, granted, JSON.stringify(assignment));
			});
		},
		async removeInTransaction(
			tx: SerializablePostgresTransaction,
			subject: ResourceRef,
		): Promise<boolean> {
			return write(tx, async () => {
				const { rowCount } = await tx.query(`DELETE FROM ${table} WHERE ${KEY}`, key(subject));
				if (rowCount !== 0 && rowCount !== 1)
					throw new Error("Unexpected local identity delete count");
				return rowCount === 1;
			});
		},
	});
}
