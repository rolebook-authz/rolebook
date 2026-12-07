import { canonicalValueJson } from "@rolebook/core";
import { validOpaqueId, type TenantContext } from "@rolebook/sharing";
import { resourceDeletedInTransaction } from "./lifecycle.js";
import { protectedIntentDigest, type ReceiptIntent } from "./mutation-journal.js";
import {
	ProtectedWritePostconditionError,
	type ProtectedUpdateIntent,
} from "./protected-authority.js";
import { quoteIdentifier } from "./schema.js";

/** Callback-free deletion of one existing resource and its live sharing authority. */
export interface ManagedDeleteIntent extends Omit<
	ProtectedUpdateIntent,
	"payload" | "postVersion"
> {
	readonly expectedVersion: string;
}
export interface CapturedManagedDelete {
	readonly intent: ProtectedUpdateIntent;
	readonly expectedVersion: string;
}
export function captureManagedDelete(
	value: ManagedDeleteIntent,
	mappingDigest: string,
	authorityEpoch: string,
): CapturedManagedDelete {
	// Reject accessors and non-data prototypes before canonical capture, as managed updates do.
	for (const item of [value, Object.getOwnPropertyDescriptor(value, "resource")?.value]) {
		if (
			!item ||
			typeof item !== "object" ||
			![Object.prototype, null].includes(Object.getPrototypeOf(item))
		)
			throw new TypeError("Managed deletion requires plain data objects");
		for (const key of Reflect.ownKeys(item)) {
			const property = Object.getOwnPropertyDescriptor(item, key);
			if (typeof key !== "string" || !property || !("value" in property) || !property.enumerable)
				throw new TypeError("Managed deletion requires enumerable data properties");
		}
	}
	const input = JSON.parse(canonicalValueJson(value)) as ManagedDeleteIntent;
	for (const text of [
		input.resource?.type,
		input.resource?.id,
		input.action,
		input.incarnationId,
		input.idempotencyKey,
		input.expectedVersion,
	]) {
		if (
			typeof text === "string" &&
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
		)
			throw new TypeError("Managed strings must be well-formed Unicode");
	}
	if (!validOpaqueId(input.expectedVersion))
		throw new TypeError("Invalid managed deletion version");
	if (
		Object.keys(input).some(
			(key) =>
				!["resource", "action", "incarnationId", "idempotencyKey", "expectedVersion"].includes(key),
		)
	)
		throw new TypeError("Unknown managed deletion property");
	return Object.freeze({
		expectedVersion: input.expectedVersion,
		intent: Object.freeze({
			resource: Object.freeze(input.resource),
			action: input.action,
			incarnationId: input.incarnationId,
			idempotencyKey: input.idempotencyKey,
			// Private transport slot only: deletion does not create or advertise a post-version.
			postVersion: input.expectedVersion,
			payload: Object.freeze({
				mode: "managed.delete.v1",
				mappingDigest,
				authorityEpoch,
				expectedVersion: input.expectedVersion,
			}),
		}),
	});
}
import type { ParameterizedSqlExecutor, SerializablePostgresTransaction } from "./sql.js";
import type { PostgresAdapterContext } from "./statements.js";

const liveTables = (context: PostgresAdapterContext) => [
	context.ownerTable,
	context.memberTable,
	context.invitationTable,
	context.idempotencyTable,
];
export async function verifyManagedDelete(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<void> {
	const tables = liveTables(context);
	const rows = (
		await tx.query(
			`SELECT 1 FROM ${context.resourceTable} WHERE ${context.tenantColumn}=$1 AND ${context.idColumn}=$2
        UNION ALL ${tables.map((table) => `SELECT 1 FROM ${table} WHERE tenant_id=$1 AND resource_id=$2`).join(" UNION ALL ")} LIMIT 1`,
			[tenantId, resourceId],
		)
	).rows;
	if (rows.length) throw new ProtectedWritePostconditionError();
}

export async function validateManagedDelete(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	phase: "lock" | "validate",
	journalPrefix: string,
	only = false,
): Promise<void> {
	const live = liveTables(context);
	const retained = [
		context.auditTable,
		context.lifecycleTable,
		context.revisionFloorTable,
		quoteIdentifier(`${journalPrefix}_receipt_v1`),
		quoteIdentifier(`${journalPrefix}_outbox_v1`),
	];
	if (phase === "lock") {
		// These utility locks precede the SERIALIZABLE snapshot. FK additions and trigger/rule
		// DDL require incompatible locks; all cascade targets remain stable through commit.
		await tx.query(
			`LOCK TABLE ${[context.resourceTable, ...live, ...retained]
				.sort()
				.map((table) => `${only ? "ONLY " : ""}${table}`)
				.join(", ")} IN SHARE UPDATE EXCLUSIVE MODE`,
		);
		return;
	}
	const relations = [context.resourceTable, ...live, ...retained];
	const unsupported = (
		await tx.query(
			`SELECT 1 FROM pg_catalog.pg_class c
        WHERE c.oid IN (SELECT unnest($1::text[])::regclass)
          AND (c.relkind <> 'r' OR c.relpersistence <> 'p' OR c.relispartition OR c.relrowsecurity OR c.relforcerowsecurity
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent=c.oid OR i.inhrelid=c.oid))
        LIMIT 1`,
			[relations],
		)
	).rows;
	if (unsupported.length)
		throw new TypeError(
			"Managed deletion requires ordinary permanent non-inherited tables without RLS for every affected relation",
		);
	// A user trigger or rule on any affected relation, or any foreign key into the resource or live
	// tables other than the generated cascading (tenant_id, resource_id) keys from a live table.
	const unsafe = (
		await tx.query(
			`WITH protected AS (SELECT unnest($1::text[])::regclass AS oid),
	live AS (SELECT unnest($2::text[])::regclass AS oid)
SELECT 1 FROM pg_catalog.pg_trigger user_trigger
WHERE user_trigger.tgrelid IN (SELECT oid FROM protected) AND NOT user_trigger.tgisinternal
UNION ALL
SELECT 1 FROM pg_catalog.pg_rewrite rewrite_rule
WHERE rewrite_rule.ev_class IN (SELECT oid FROM protected) AND rewrite_rule.rulename <> '_RETURN'
UNION ALL
SELECT 1 FROM pg_catalog.pg_constraint foreign_key
WHERE foreign_key.contype = 'f'
	AND foreign_key.confrelid IN (SELECT unnest($5::text[])::regclass)
	AND NOT (
		foreign_key.confrelid = $3::regclass
		AND foreign_key.conrelid IN (SELECT oid FROM live)
		AND foreign_key.confdeltype = 'c'
		AND ARRAY(
			SELECT referencing.attname::text
			FROM unnest(foreign_key.conkey) WITH ORDINALITY key_column(attnum, ordinal)
			JOIN pg_catalog.pg_attribute referencing
				ON referencing.attrelid = foreign_key.conrelid AND referencing.attnum = key_column.attnum
			ORDER BY key_column.ordinal
		) = ARRAY['tenant_id', 'resource_id']::text[]
		AND ARRAY(
			SELECT referenced.attname::text
			FROM unnest(foreign_key.confkey) WITH ORDINALITY key_column(attnum, ordinal)
			JOIN pg_catalog.pg_attribute referenced
				ON referenced.attrelid = foreign_key.confrelid AND referenced.attnum = key_column.attnum
			ORDER BY key_column.ordinal
		) = $4::text[]
	)
LIMIT 1`,
			[
				relations,
				live,
				context.resourceTable,
				[context.descriptor.tenantColumn, context.descriptor.idColumn],
				[context.resourceTable, ...live],
			],
		)
	).rows;
	if (unsafe.length)
		throw new TypeError(
			"Managed deletion requires isolated first-party cascade relationships without triggers or rules",
		);
}

/**
 * The managed application DELETE: exactly one row at the expected version whose live owner row
 * carries the intent's incarnation, or the postcondition fails.
 */
export async function deleteManagedRow(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	captured: CapturedManagedDelete,
): Promise<"applied"> {
	const intent = captured.intent;
	const result = await transaction.query(
		`DELETE FROM ONLY ${context.resourceTable}
WHERE ${context.tenantColumn}=$1 AND ${context.idColumn}=$2
	AND (${quoteIdentifier(context.descriptor.resourceVersionColumn)}::text COLLATE "C")=($3::text COLLATE "C")
	AND EXISTS (
		SELECT 1 FROM ${context.ownerTable}
		WHERE tenant_id=$4 AND resource_id=$5 AND incarnation_id=$6
	)
RETURNING 1`,
		[
			tenantId,
			intent.resource.id,
			captured.expectedVersion,
			tenantId,
			intent.resource.id,
			intent.incarnationId,
		],
	);
	if (result.rows.length !== 1) throw new ProtectedWritePostconditionError();
	return "applied";
}

export async function applyManagedDelete(
	context: PostgresAdapterContext,
	tx: SerializablePostgresTransaction,
	input: {
		scope: TenantContext;
		intent: CapturedManagedDelete;
		sharingRevision: string;
		occurredAt: string;
		receiptIntent: ReceiptIntent;
	},
) {
	const { scope, intent: captured } = input;
	const intent = captured.intent;
	const lifecycleKey = `managed-delete:${protectedIntentDigest(input.receiptIntent)}`;
	const status = await resourceDeletedInTransaction(context, tx, {
		tenantId: scope.tenantId,
		resourceId: intent.resource.id,
		actor: scope.actor,
		requiredEligibleSubjects: [scope.actor],
		idempotencyKey: lifecycleKey,
		idempotencyFingerprint: input.receiptIntent.payloadDigest,
		expectedResourceVersion: captured.expectedVersion,
		expectedSharingRevision: input.sharingRevision,
		occurredAt: new Date(input.occurredAt),
		deleteResource: (transaction) =>
			deleteManagedRow(context, transaction, scope.tenantId, captured),
	});
	if (status !== "applied") throw new ProtectedWritePostconditionError();
	await verifyManagedDelete(context, tx, scope.tenantId, intent.resource.id);
	return {
		deleted: true,
		resource: intent.resource,
		incarnationId: intent.incarnationId,
		version: captured.expectedVersion,
	};
}
