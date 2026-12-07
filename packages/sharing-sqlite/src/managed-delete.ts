import { canonicalValueJson } from "@rolebook/core";
import { validOpaqueId, type TenantContext } from "@rolebook/sharing";
import { isAccessChangePositionTrigger, positionCounterTable } from "./access-change-delivery.js";
import { resourceDeletedInTransaction } from "./lifecycle.js";
import { resourceKeyGuardState } from "./migrate.js";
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
import type { ParameterizedSqliteExecutor, ImmediateSqliteTransaction } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

const liveTables = (context: SqliteAdapterContext) => [
	context.ownerTable,
	context.memberTable,
	context.invitationTable,
	context.idempotencyTable,
];
export async function verifyManagedDelete(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<void> {
	const tables = liveTables(context);
	const rows = (
		await tx.query(
			`SELECT 1 FROM ${context.resourceTable} WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?
        UNION ALL ${tables.map((table) => `SELECT 1 FROM ${table} WHERE tenant_id=? AND resource_id=?`).join(" UNION ALL ")} LIMIT 1`,
			Array.from({ length: 5 }, () => [tenantId, resourceId]).flat(),
		)
	).rows;
	if (rows.length) throw new ProtectedWritePostconditionError();
}

export async function validateManagedDelete(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	_phase: "lock" | "validate",
	journalPrefix: string,
): Promise<void> {
	// IMMEDIATE owns the only writer, so main/temp schema cannot drift during inspection/DML.
	const live = liveTables(context).map((table) =>
		table.slice('"main"."'.length, -1).replaceAll('""', '"'),
	);
	const retained = [context.auditTable, context.lifecycleTable, context.revisionFloorTable].map(
		(table) => table.slice('"main"."'.length, -1).replaceAll('""', '"'),
	);
	const auditName = retained[0] as string;
	const protectedNames = [
		context.applicationTable,
		...live,
		...retained,
		`${journalPrefix}_receipt_v1`,
		`${journalPrefix}_outbox_v1`,
	].map((name) => name.toLowerCase());
	// The admitted delivery trigger writes its position counter on every audit insert, so that
	// table is held to the same rules: permanent, in main, unshadowed, and without triggers.
	const delivery = (
		await tx.query(
			"SELECT name,tbl_name,sql FROM main.sqlite_schema WHERE type='trigger' AND tbl_name = ?",
			[auditName],
		)
	).rows.find((trigger) =>
		isAccessChangePositionTrigger(auditName, {
			name: trigger.name,
			tableName: trigger.tbl_name,
			sql: trigger.sql,
		}),
	);
	const counter = positionCounterTable(delivery?.sql);
	if (counter) protectedNames.push(counter.toLowerCase());

	const relationKinds = (await tx.query("SELECT schema,name,type FROM pragma_table_list")).rows;
	const temporaryNames = (await tx.query("SELECT name FROM temp.sqlite_schema")).rows;
	for (const name of protectedNames) {
		if (
			!relationKinds.some(
				(row) =>
					row.schema === "main" && String(row.name).toLowerCase() === name && row.type === "table",
			) ||
			temporaryNames.some((row) => String(row.name).toLowerCase() === name)
		)
			throw new TypeError(
				"Managed deletion requires ordinary permanent tables without temporary shadows for every affected relation",
			);
	}
	for (const schema of ["main", "temp"]) {
		const triggers = (
			await tx.query(`SELECT name,tbl_name,sql FROM ${schema}.sqlite_schema WHERE type='trigger'`)
		).rows;
		for (const trigger of triggers) {
			if (!protectedNames.includes(String(trigger.tbl_name).toLowerCase())) continue;
			if (
				schema === "main" &&
				(trigger.name === context.keyGuard.name ||
					(trigger.name === context.deleteCleanup.name &&
						(await resourceKeyGuardState(tx, context.deleteCleanup)) === "exact")) &&
				trigger.tbl_name === context.applicationTable
			)
				continue;
			// The access-change delivery trigger positions inserted audit rows; it never fires on a
			// delete or an update, so it is admitted when it is exactly the generated one.
			if (
				schema === "main" &&
				isAccessChangePositionTrigger(auditName, {
					name: trigger.name,
					tableName: trigger.tbl_name,
					sql: trigger.sql,
				})
			)
				continue;
			throw new TypeError("Managed deletion rejects triggers on cascade targets");
		}
		const tables = (await tx.query(`SELECT name FROM ${schema}.sqlite_schema WHERE type='table'`))
			.rows;
		for (const table of tables) {
			const name = String(table.name);
			// The name is bound, never quoted as a first-party identifier: the catalog also holds
			// SQLite's own tables (`sqlite_sequence`, `sqlite_stat1`) and application tables with
			// any legal name, and every one of them must be inspected, not refused.
			const foreignKeys = (
				await tx.query("SELECT * FROM pragma_foreign_key_list(?, ?)", [name, schema])
			).rows;
			const groups = new Map<unknown, (typeof foreignKeys)[number][]>();
			for (const fk of foreignKeys) groups.set(fk.id, [...(groups.get(fk.id) ?? []), fk]);
			for (const keys of groups.values()) {
				const first = keys[0];
				if (
					!first ||
					![context.applicationTable, ...live]
						.map((name) => name.toLowerCase())
						.includes(String(first.table).toLowerCase())
				)
					continue;
				if (
					schema !== "main" ||
					!live.includes(name) ||
					first.table !== context.applicationTable ||
					keys.length !== 2 ||
					keys.some(
						(key, i) =>
							key.seq !== i ||
							key.on_delete !== "CASCADE" ||
							key.from !== ["tenant_id", "resource_id"][i] ||
							key.to !== [context.descriptor.tenantColumn, context.descriptor.idColumn][i],
					)
				)
					throw new TypeError(
						"Managed deletion requires isolated first-party cascade relationships",
					);
			}
		}
	}
}

/**
 * The managed application DELETE: exactly one row at the expected text version whose live owner
 * row carries the intent's incarnation, or the postcondition fails.
 */
export async function deleteManagedRow(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	captured: CapturedManagedDelete,
): Promise<"applied"> {
	const intent = captured.intent;
	const result = await transaction.query(
		`DELETE FROM ${context.resourceTable}
WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?
	AND typeof(${quoteIdentifier(context.descriptor.resourceVersionColumn)})='text'
	AND ${quoteIdentifier(context.descriptor.resourceVersionColumn)} COLLATE BINARY=?
	AND EXISTS (
		SELECT 1 FROM ${context.ownerTable}
		WHERE tenant_id=? AND resource_id=? AND incarnation_id=?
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
	context: SqliteAdapterContext,
	tx: ImmediateSqliteTransaction,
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
