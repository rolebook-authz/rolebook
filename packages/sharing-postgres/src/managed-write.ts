/** Immutable descriptor capture and generated SQL for managed PostgreSQL writes. */
import { canonicalValueJson } from "@rolebook/core";
import { validOpaqueId } from "@rolebook/sharing";
import { protectedIntentDigest } from "./mutation-journal.js";
import {
	ProtectedWritePostconditionError,
	ProtectedWriteDeniedError,
	type ProtectedUpdateIntent,
} from "./protected-authority.js";
import { requireExactPostgresText } from "./protected-snapshot.js";
import { assertIdentifierPart, quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow, SqlValue } from "./sql.js";
import type { PostgresAdapterContext } from "./statements.js";

export type ManagedScalarCodec = "text" | "boolean" | "safe-integer";
export interface PostgresManagedField {
	readonly field: string;
	readonly column: string;
	readonly codec: ManagedScalarCodec;
	readonly nullable?: boolean;
}
export interface PostgresManagedWriteDescriptor {
	readonly target: {
		readonly schema: string;
		readonly table: string;
		readonly userColumns: readonly string[];
	};
	readonly fields: readonly PostgresManagedField[];
}
export interface ManagedUpdateIntent extends Omit<ProtectedUpdateIntent, "payload"> {
	readonly expectedVersion: string;
	readonly patch: Readonly<Record<string, string | boolean | number | null>>;
}
/** Atomic, same-adapter updates of 1–32 distinct existing resources. */
export interface ManagedUpdateBatchIntent {
	readonly idempotencyKey: string;
	readonly updates: readonly Omit<ManagedUpdateIntent, "idempotencyKey">[];
}
export interface CapturedManagedUpdate {
	readonly intent: ProtectedUpdateIntent;
	readonly expectedVersion: string;
	readonly fields: readonly PostgresManagedField[];
	readonly values: readonly SqlValue[];
}
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const fieldName = (x: unknown): x is string =>
	typeof x === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(x) && !forbidden.has(x);
const parts = (table: unknown): readonly string[] =>
	Array.isArray(table) ? table : typeof table === "string" ? table.split(".") : [];
export function bindPostgresManagedDescriptor(
	context: PostgresAdapterContext,
	value: PostgresManagedWriteDescriptor,
) {
	assertDataObject(value);
	assertDataObject(value.target);
	if (!Array.isArray(value.fields)) throw new TypeError("Managed fields must be an array");
	for (const field of value.fields) assertDataObject(field);
	const descriptor = JSON.parse(canonicalValueJson(value)) as PostgresManagedWriteDescriptor;
	const target = [descriptor.target?.schema, descriptor.target?.table],
		actual = parts(context.descriptor.table);
	if (
		actual.length !== 2 ||
		target[0] !== actual[0] ||
		target[1] !== actual[1] ||
		!Array.isArray(descriptor.target?.userColumns) ||
		!Array.isArray(descriptor.fields) ||
		descriptor.fields.length < 1 ||
		descriptor.fields.length > 64
	)
		throw new TypeError("Invalid managed descriptor");
	const columns = new Set<string>();
	for (const c of descriptor.target.userColumns) {
		assertIdentifierPart(c);
		const k = c.toLowerCase();
		if (columns.has(k)) throw new TypeError("Duplicate managed column");
		columns.add(k);
	}
	const reserved = [
		context.descriptor.tenantColumn,
		context.descriptor.idColumn,
		context.descriptor.resourceVersionColumn,
		context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
	];
	for (const c of reserved)
		if (!descriptor.target.userColumns.includes(c))
			throw new TypeError("Managed projection must include identity/version columns");
	const names = new Set<string>(),
		mapped = new Set<string>();
	for (const f of descriptor.fields) {
		if (
			!fieldName(f.field) ||
			names.has(f.field.toLowerCase()) ||
			!fieldName(f.column) ||
			!descriptor.target.userColumns.includes(f.column) ||
			mapped.has(f.column.toLowerCase()) ||
			reserved.some((c) => c.toLowerCase() === f.column.toLowerCase()) ||
			!["text", "boolean", "safe-integer"].includes(f.codec) ||
			(f.nullable !== undefined && typeof f.nullable !== "boolean")
		)
			throw new TypeError("Invalid managed field mapping");
		names.add(f.field.toLowerCase());
		mapped.add(f.column.toLowerCase());
		Object.freeze(f);
	}
	const compare = (a: PostgresManagedField, b: PostgresManagedField) =>
		a.field < b.field ? -1 : a.field > b.field ? 1 : 0;
	const mappingDigest = protectedIntentDigest({
		mode: "managed.update.v1",
		target: { table: [...target], userColumns: [...descriptor.target.userColumns] },
		identity: reserved,
		sharingAuthority: {
			ownerTable: context.ownerTable,
			memberTable: context.memberTable,
			incarnationColumn: "incarnation_id",
		},
		fields: [...descriptor.fields]
			.map((f) => ({
				field: f.field,
				column: f.column,
				codec: f.codec,
				nullable: f.nullable === true,
			}))
			.sort(compare),
	});
	Object.freeze(descriptor.fields);
	Object.freeze(descriptor.target.userColumns);
	Object.freeze(descriptor.target);
	Object.freeze(descriptor);
	const capture = (input: ManagedUpdateIntent): CapturedManagedUpdate => {
		assertDataObject(input);
		assertDataObject(Object.getOwnPropertyDescriptor(input, "patch")?.value);
		assertDataObject(Object.getOwnPropertyDescriptor(input, "resource")?.value);
		const x = JSON.parse(canonicalValueJson(input)) as ManagedUpdateIntent;
		assertWellFormedStrings(x);
		if (
			!validOpaqueId(x.expectedVersion) ||
			!validOpaqueId(x.postVersion) ||
			x.expectedVersion === x.postVersion ||
			!x.patch ||
			Array.isArray(x.patch)
		)
			throw new TypeError("Invalid managed intent");
		const keys = Object.keys(x.patch).sort();
		if (keys.length < 1 || keys.length > 64)
			throw new TypeError("Managed patch must contain 1 to 64 fields");
		const fields: PostgresManagedField[] = [],
			values: SqlValue[] = [],
			entries: unknown[] = [];
		for (const key of keys) {
			const f = descriptor.fields.find((v) => v.field === key),
				item = x.patch[key];
			if (item === undefined) throw new TypeError("Missing managed scalar");
			if (!f) throw new TypeError("Unknown managed field");
			if (item === null) {
				if (!f.nullable) throw new TypeError("Managed field is not nullable");
			} else if (
				f.codec === "text"
					? typeof item !== "string"
					: f.codec === "boolean"
						? typeof item !== "boolean"
						: typeof item !== "number" || !Number.isSafeInteger(item)
			)
				throw new TypeError("Invalid managed scalar");
			fields.push(f);
			values.push(item);
			entries.push([key, f.codec, item]);
		}
		return Object.freeze({
			intent: {
				resource: x.resource,
				action: x.action,
				incarnationId: x.incarnationId,
				idempotencyKey: x.idempotencyKey,
				postVersion: x.postVersion,
				payload: {
					mode: "managed.update.v1",
					mappingDigest,
					expectedVersion: x.expectedVersion,
					entries,
				},
			},
			expectedVersion: x.expectedVersion,
			fields: Object.freeze(fields),
			values: Object.freeze(values),
		});
	};
	const load = async (tx: ParameterizedSqlExecutor, tenant: string, id: string) => {
		const columns = descriptor.target.userColumns.map(quoteIdentifier).join(", ");
		const rows = (
			await tx.query<SqlRow>(
				`SELECT ${columns} FROM ONLY ${quoteIdentifier(target)} WHERE ${context.tenantColumn}=$1 AND ${context.idColumn}=$2 FOR UPDATE`,
				[tenant, id],
			)
		).rows;
		if (rows.length === 0) throw new ProtectedWriteDeniedError();
		if (rows.length !== 1) throw new ProtectedWritePostconditionError();
		const row = rows[0];
		if (!row) throw new ProtectedWritePostconditionError();
		await requireExactPostgresText(
			tx,
			quoteIdentifier(target),
			descriptor.target.userColumns,
			context.tenantColumn,
			context.idColumn,
			tenant,
			id,
			row,
		);
		if (typeof row[context.descriptor.resourceVersionColumn] !== "string")
			throw new TypeError("Managed versions require text storage");
		for (const f of descriptor.fields) {
			const value = row[f.column];
			if (value === null) {
				if (!f.nullable) throw new TypeError("Managed non-null field contains NULL");
				continue;
			}
			if (f.codec === "text" && typeof value !== "string")
				throw new TypeError("Managed text field has invalid storage value");
			if (f.codec === "boolean" && typeof value !== "boolean")
				throw new TypeError("Managed boolean field has invalid storage value");
			if (
				f.codec === "safe-integer" &&
				!(typeof value === "number" && Number.isSafeInteger(value)) &&
				!(
					typeof value === "string" &&
					/^-?[0-9]+$/.test(value) &&
					BigInt(value) >= BigInt(Number.MIN_SAFE_INTEGER) &&
					BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)
				)
			)
				throw new TypeError("Managed integer field has invalid storage value");
		}
		return row;
	};
	const validate = async (tx: ParameterizedSqlExecutor) => {
		const catalog = (
			await tx.query(
				`SELECT
	target_class.relkind,
	target_class.relpersistence,
	array_agg(attribute.attname::text ORDER BY attribute.attnum)
		FILTER (WHERE attribute.attnum > 0 AND NOT attribute.attisdropped) AS columns,
	jsonb_object_agg(attribute.attname, format_type(attribute.atttypid, attribute.atttypmod))
		FILTER (WHERE attribute.attnum > 0 AND NOT attribute.attisdropped) AS types,
	jsonb_object_agg(attribute.attname, attribute.atttypid::integer)
		FILTER (WHERE attribute.attnum > 0 AND NOT attribute.attisdropped) AS type_oids,
	jsonb_object_agg(attribute.attname, attribute.attnotnull)
		FILTER (WHERE attribute.attnum > 0 AND NOT attribute.attisdropped) AS notnull,
	bool_or(attribute.attgenerated <> '') AS generated,
	EXISTS (
		SELECT 1 FROM pg_catalog.pg_trigger user_trigger
		WHERE user_trigger.tgrelid = target_class.oid AND NOT user_trigger.tgisinternal
	) AS triggers,
	EXISTS (
		SELECT 1 FROM pg_catalog.pg_rewrite rewrite_rule
		WHERE rewrite_rule.ev_class = target_class.oid AND rewrite_rule.rulename <> '_RETURN'
	) AS rules,
	EXISTS (
		SELECT 1 FROM pg_catalog.pg_inherits inheritance
		WHERE inheritance.inhparent = target_class.oid OR inheritance.inhrelid = target_class.oid
	) AS inherits
FROM pg_catalog.pg_class target_class
JOIN pg_catalog.pg_namespace target_namespace
	ON target_namespace.oid = target_class.relnamespace
LEFT JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = target_class.oid
WHERE target_namespace.nspname = $1 AND target_class.relname = $2
GROUP BY target_class.oid, target_class.relkind, target_class.relpersistence`,
				target,
			)
		).rows[0];
		if (
			catalog?.relkind !== "r" ||
			catalog.relpersistence !== "p" ||
			catalog.generated === true ||
			catalog.triggers === true ||
			catalog.rules === true ||
			catalog.inherits === true ||
			!Array.isArray(catalog.columns) ||
			catalog.columns.length !== descriptor.target.userColumns.length ||
			catalog.columns.some((c, i) => c !== descriptor.target.userColumns[i])
		)
			throw new TypeError("Managed target schema is unsupported");
		const types = catalog.type_oids as Record<string, unknown> | undefined;
		const notnull = catalog.notnull as Record<string, unknown> | undefined;
		const versionType = types?.[context.descriptor.resourceVersionColumn];
		if (versionType !== 25 && versionType !== 1043)
			throw new TypeError("Managed versions require text storage");
		for (const f of descriptor.fields) {
			const type = types?.[f.column];
			const valid =
				f.codec === "text"
					? type === 25 || type === 1043
					: f.codec === "boolean"
						? type === 16
						: type === 20 || type === 21 || type === 23;
			if (!valid || (f.nullable && notnull?.[f.column] === true))
				throw new TypeError("Managed codec does not match schema");
		}
	};
	const apply = async (
		tx: ParameterizedSqlExecutor,
		tenant: string,
		id: string,
		input: CapturedManagedUpdate,
		_before: SqlRow,
	) => {
		const sets = input.fields.map((f, i) => `${quoteIdentifier(f.column)}=$${i + 1}`),
			permitted = new Set(
				[...input.fields.map((f) => f.column), context.descriptor.resourceVersionColumn].map((x) =>
					x.toLowerCase(),
				),
			),
			unchanged = descriptor.target.userColumns.filter((c) => !permitted.has(c.toLowerCase()));
		// One [is null, text] pair per column the update must not touch.
		const unchangedColumnPairs = unchanged
			.map((column) => {
				const quoted = quoteIdentifier(column);
				return `jsonb_build_array(${quoted} IS NULL, ${quoted}::text)`;
			})
			.join(",");
		const fingerprint = async () => {
			const row = (
				await tx.query(
					`SELECT jsonb_build_array(VARIADIC ARRAY[${unchangedColumnPairs}])::text AS value
FROM ONLY ${quoteIdentifier(target)}
WHERE ${context.tenantColumn}=$1 AND ${context.idColumn}=$2`,
					[tenant, id],
				)
			).rows[0];
			if (typeof row?.value !== "string") throw new Error("Managed resource missing");
			return row.value;
		};
		const beforeFingerprint = await fingerprint();
		const versionIndex = input.values.length + 1;
		const versionColumn = quoteIdentifier(context.descriptor.resourceVersionColumn);
		const result = await tx.query(
			`UPDATE ONLY ${quoteIdentifier(target)}
SET ${sets.join(", ")}, ${versionColumn}=$${versionIndex}
WHERE ${context.tenantColumn}=$${versionIndex + 1} AND ${context.idColumn}=$${versionIndex + 2}
	AND (${versionColumn}::text COLLATE "C")=($${versionIndex + 3}::text COLLATE "C")
	AND EXISTS (
		SELECT 1 FROM ${context.ownerTable}
		WHERE tenant_id=$${versionIndex + 4} AND resource_id=$${versionIndex + 5}
			AND incarnation_id=$${versionIndex + 6}
	)
RETURNING 1`,
			[
				...input.values,
				input.intent.postVersion,
				tenant,
				id,
				input.expectedVersion,
				tenant,
				id,
				input.intent.incarnationId,
			],
		);
		if (result.rowCount !== 1) throw new ProtectedWritePostconditionError();
		const verify = async () => {
			const after = await load(tx, tenant, id);
			if (after[context.descriptor.resourceVersionColumn] !== input.intent.postVersion)
				throw new ProtectedWritePostconditionError();
			if (beforeFingerprint !== (await fingerprint())) throw new ProtectedWritePostconditionError();
			for (const [i, f] of input.fields.entries()) {
				const expected = input.values[i];
				if (expected === undefined) throw new Error("Missing managed value");
				const column = quoteIdentifier(f.column);
				// Text compares byte-for-byte; other codecs compare as their own type.
				const sameValue =
					f.codec === "text"
						? `(${column} COLLATE "C") IS NOT DISTINCT FROM ($1::text COLLATE "C")`
						: `${column} IS NOT DISTINCT FROM $1`;
				const check = (
					await tx.query(
						`SELECT ${sameValue} AS same
FROM ONLY ${quoteIdentifier(target)}
WHERE ${context.tenantColumn}=$2 AND ${context.idColumn}=$3`,
						[expected, tenant, id],
					)
				).rows[0];
				if (check?.same !== true) throw new ProtectedWritePostconditionError();
			}
			return after;
		};
		return { after: await verify(), verify };
	};
	const lock = async (tx: ParameterizedSqlExecutor, only = false): Promise<void> => {
		await tx.query(
			`LOCK TABLE ${only ? "ONLY " : ""}${quoteIdentifier(target)} IN ROW EXCLUSIVE MODE`,
		);
	};
	return Object.freeze({ descriptor, mappingDigest, capture, lock, validate, load, apply });
}

function assertDataObject(value: unknown): asserts value is Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		throw new TypeError("Managed request must use plain data objects");
	for (const key of Reflect.ownKeys(value)) {
		const property = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || !property || !property.enumerable || !("value" in property))
			throw new TypeError("Managed request cannot contain symbols, hidden properties or accessors");
	}
}

function assertWellFormedStrings(value: unknown): void {
	if (typeof value === "string") {
		if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value))
			throw new TypeError("Managed strings must be well-formed Unicode");
	} else if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			assertWellFormedStrings(key);
			assertWellFormedStrings(item);
		}
	}
}
