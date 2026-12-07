import { canonicalValueJson } from "@rolebook/core";
import { validOpaqueId } from "@rolebook/sharing";
import { ProtectedWritePostconditionError } from "./errors.js";
import { resourceKeyGuardState } from "./migrate.js";
import { protectedIntentDigest } from "./mutation-journal.js";
import type { ProtectedUpdateIntent } from "./protected-authority.js";
import {
	exactSqliteCellSql,
	requireExactSqliteText,
	requireValidSqliteTextEncoding,
	readSqliteTextEncoding,
} from "./protected-snapshot.js";
import { quoteIdentifier, RESOURCE_VERSION_ALIAS, SHARING_REVISION_ALIAS } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";
export interface ManagedWriteField {
	readonly field: string;
	readonly column: string;
	readonly codec: "text" | "boolean" | "safe-integer";
	readonly nullable?: boolean;
}
export interface ManagedWriteDescriptor {
	readonly target: {
		readonly schema?: string;
		readonly table: string;
		readonly userColumns: readonly string[];
	};
	readonly fields: readonly ManagedWriteField[];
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
	readonly fields: readonly ManagedWriteField[];
	readonly values: readonly SqlValue[];
}
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const identifier = (value: string) =>
	typeof value === "string" &&
	value.length <= 128 &&
	/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) &&
	!forbidden.has(value);
export function bindManagedDescriptor(
	context: SqliteAdapterContext,
	value: ManagedWriteDescriptor,
) {
	assertDataObject(value);
	assertDataObject(value.target);
	if (!Array.isArray(value.fields)) throw new TypeError("Managed fields must be an array");
	for (const field of value.fields) assertDataObject(field);
	const descriptor = JSON.parse(canonicalValueJson(value)) as ManagedWriteDescriptor;
	if (
		(descriptor.target.schema ?? "main") !== "main" ||
		descriptor.target.table !== context.applicationTable ||
		!Array.isArray(descriptor.target.userColumns) ||
		!Array.isArray(descriptor.fields) ||
		descriptor.fields.length < 1 ||
		descriptor.fields.length > 64
	)
		throw new TypeError("Invalid managed descriptor");
	const columns = new Set<string>();
	for (const column of descriptor.target.userColumns) {
		quoteIdentifier(column);
		if ([RESOURCE_VERSION_ALIAS, SHARING_REVISION_ALIAS].includes(column.toLowerCase()))
			throw new TypeError("Managed columns cannot use reserved adapter aliases");
		if (columns.has(column.toLowerCase())) throw new TypeError("Duplicate managed column");
		columns.add(column.toLowerCase());
	}
	const names = new Set<string>(),
		mapped = new Set<string>();
	const reserved = [
		context.descriptor.tenantColumn,
		context.descriptor.idColumn,
		context.descriptor.resourceVersionColumn,
		context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
	];
	for (const column of reserved)
		if (!descriptor.target.userColumns.includes(column))
			throw new TypeError("Managed projection must include identity/version columns");
	for (const field of descriptor.fields) {
		if (
			!identifier(field.field) ||
			names.has(field.field.toLowerCase()) ||
			!descriptor.target.userColumns.includes(field.column) ||
			mapped.has(field.column.toLowerCase()) ||
			reserved.some((c) => c.toLowerCase() === field.column.toLowerCase()) ||
			!["text", "boolean", "safe-integer"].includes(field.codec) ||
			(field.nullable !== undefined && typeof field.nullable !== "boolean")
		)
			throw new TypeError("Invalid managed field mapping");
		names.add(field.field.toLowerCase());
		mapped.add(field.column.toLowerCase());
		Object.freeze(field);
	}
	const mappingDigest = protectedIntentDigest({
		mode: "managed.update.v1",
		target: {
			...descriptor.target,
			schema: "main",
			userColumns: [...descriptor.target.userColumns],
		},
		identity: {
			columns: reserved,
			ownerTable: context.ownerTable,
			memberTable: context.memberTable,
			incarnationColumn: "incarnation_id",
		},
		fields: descriptor.fields
			.map((field) => ({ ...field, nullable: field.nullable ?? false }))
			.sort((a, b) => (a.field < b.field ? -1 : a.field > b.field ? 1 : 0)),
	});
	Object.freeze(descriptor.fields);
	Object.freeze(descriptor.target.userColumns);
	Object.freeze(descriptor.target);
	Object.freeze(descriptor);
	const capture = (input: ManagedUpdateIntent): CapturedManagedUpdate => {
		assertDataObject(input);
		const patch = Object.getOwnPropertyDescriptor(input, "patch")?.value;
		assertDataObject(patch);
		assertDataObject(Object.getOwnPropertyDescriptor(input, "resource")?.value);
		const captured = JSON.parse(canonicalValueJson(input)) as ManagedUpdateIntent;
		assertWellFormedStrings(captured);
		if (
			!validOpaqueId(captured.expectedVersion) ||
			!validOpaqueId(captured.postVersion) ||
			captured.expectedVersion === captured.postVersion ||
			!captured.patch ||
			Array.isArray(captured.patch)
		)
			throw new TypeError("Invalid managed intent");
		const keys = Object.keys(captured.patch).sort();
		if (keys.length < 1 || keys.length > 64)
			throw new TypeError("Managed patch must contain 1 to 64 fields");
		const fields: ManagedWriteField[] = [],
			values: SqlValue[] = [],
			entries: unknown[] = [];
		for (const key of keys) {
			const field = descriptor.fields.find((f) => f.field === key);
			if (!field) throw new TypeError("Unknown managed field");
			const item = captured.patch[key];
			if (item === null) {
				if (!field.nullable) throw new TypeError("Managed field is not nullable");
			} else if (
				field.codec === "text"
					? typeof item !== "string"
					: field.codec === "boolean"
						? typeof item !== "boolean"
						: typeof item !== "number" || !Number.isSafeInteger(item)
			)
				throw new TypeError("Invalid managed scalar");
			fields.push(field);
			if (item === undefined) throw new TypeError("Missing managed scalar");
			values.push(typeof item === "boolean" ? (item ? 1 : 0) : item);
			entries.push([key, field.codec, item]);
		}
		return Object.freeze({
			intent: {
				resource: captured.resource,
				action: captured.action,
				incarnationId: captured.incarnationId,
				idempotencyKey: captured.idempotencyKey,
				postVersion: captured.postVersion,
				payload: {
					mode: "managed.update.v1",
					mappingDigest,
					expectedVersion: captured.expectedVersion,
					entries,
				},
			},
			expectedVersion: captured.expectedVersion,
			fields: Object.freeze(fields),
			values: Object.freeze(values),
		});
	};
	const load = async (tx: ParameterizedSqliteExecutor, tenantId: string, id: string) => {
		const textEncoding = await readSqliteTextEncoding(tx);
		const terms = descriptor.target.userColumns.map(
			(column) =>
				`json_array(typeof(${quoteIdentifier(column)}),${exactSqliteCellSql(quoteIdentifier(column))}) AS ${quoteIdentifier(column)}`,
		);
		const physical = (
			await tx.query(
				`SELECT ${terms.join(",")} FROM ${context.resourceTable} WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?`,
				[tenantId, id],
			)
		).rows[0];
		if (!physical) throw new ProtectedWritePostconditionError();

		requireValidSqliteTextEncoding(
			descriptor.target.userColumns.map(
				(column) => JSON.parse(String(physical[column])) as unknown[],
			),
			textEncoding,
		);
		const rows = (
			await tx.query(
				`SELECT ${descriptor.target.userColumns
					.map((c) => {
						const quoted = quoteIdentifier(c);
						return `CASE WHEN typeof(${quoted})='integer' AND (${quoted}>9007199254740991 OR ${quoted} < -9007199254740991) THEN CAST(${quoted} AS TEXT) ELSE ${quoted} END AS ${quoted}`;
					})
					.join(
						",",
					)}, ${context.selectionAliases} FROM ${context.resourceTable} WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?`,
				[tenantId, id],
			)
		).rows;
		const row = rows[0];
		if (rows.length !== 1 || !row) throw new ProtectedWritePostconditionError();
		requireExactSqliteText(
			descriptor.target.userColumns,
			row,
			descriptor.target.userColumns.map(
				(column) => JSON.parse(String(physical[column])) as unknown[],
			),
			textEncoding,
		);
		if (
			typeof row[context.descriptor.resourceVersionColumn] !== "string" ||
			(JSON.parse(String(physical[context.descriptor.resourceVersionColumn])) as unknown[])[0] !==
				"text"
		)
			throw new TypeError("Managed versions require TEXT storage");
		for (const field of descriptor.fields) {
			const actual = row[field.column];
			const cell = JSON.parse(String(physical[field.column])) as unknown[];
			const storageType = cell[0];
			if (actual === null) {
				if (!field.nullable || storageType !== "null")
					throw new TypeError("Managed mapped value is not nullable");
			} else if (
				field.codec === "text"
					? storageType !== "text" || typeof actual !== "string"
					: field.codec === "boolean"
						? storageType !== "integer" || (actual !== 0 && actual !== 1)
						: storageType !== "integer" ||
							typeof actual !== "number" ||
							!Number.isSafeInteger(actual)
			)
				throw new TypeError("Managed mapped storage value violates codec");
		}
		return { row, physical };
	};
	const validate = async (tx: ParameterizedSqliteExecutor) => {
		const shadow = (
			await tx.query(
				"SELECT name FROM temp.sqlite_schema WHERE name = ? COLLATE NOCASE OR (type='trigger' AND tbl_name = ? COLLATE NOCASE)",
				[descriptor.target.table, descriptor.target.table],
			)
		).rows;
		if (shadow.length) throw new TypeError("Managed temporary target is unsupported");
		const kind = (
			await tx.query("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?", [
				descriptor.target.table,
			])
		).rows[0];
		if (kind?.type !== "table")
			throw new TypeError("Managed target must be an ordinary permanent table");
		const schema = (
			await tx.query("SELECT type,sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE", [
				descriptor.target.table,
			])
		).rows[0];
		if (
			schema?.type !== "table" ||
			typeof schema.sql !== "string" ||
			/^CREATE\s+VIRTUAL/i.test(schema.sql)
		)
			throw new TypeError("Managed target must be an ordinary permanent table");
		const triggers = (
			await tx.query(
				"SELECT name FROM main.sqlite_schema WHERE type='trigger' AND tbl_name = ? COLLATE NOCASE",
				[descriptor.target.table],
			)
		).rows;
		if (
			triggers.length !== 2 ||
			(await resourceKeyGuardState(tx, context.deleteCleanup)) !== "exact" ||
			(await resourceKeyGuardState(tx, context.keyGuard)) !== "exact"
		)
			throw new TypeError(
				"Managed target requires the exact first-party key guard and delete cleanup triggers; rerun applyResourceSharingMigrations()",
			);
		const info = (
			await tx.query(`PRAGMA main.table_xinfo(${quoteIdentifier(context.applicationTable)})`)
		).rows;
		if (
			info.length !== descriptor.target.userColumns.length ||
			info.some(
				(row, index) =>
					row.hidden !== 0 ||
					typeof row.name !== "string" ||
					!columns.has(row.name.toLowerCase()) ||
					row.name !== descriptor.target.userColumns[index],
			)
		)
			throw new TypeError("Managed column projection does not match schema");
		if (
			String(
				info.find((row) => row.name === context.descriptor.resourceVersionColumn)?.type,
			).toUpperCase() !== "TEXT"
		)
			throw new TypeError("Managed versions require TEXT schema");
		for (const field of descriptor.fields) {
			const column = info.find(
				(row) => String(row.name).toLowerCase() === field.column.toLowerCase(),
			);
			if (
				!column ||
				String(column.type).toUpperCase() !== (field.codec === "text" ? "TEXT" : "INTEGER") ||
				(field.nullable && column.notnull === 1)
			)
				throw new TypeError("Managed codec does not match schema");
		}
	};
	const apply = async (
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
		id: string,
		input: CapturedManagedUpdate,
		before: { row: SqlRow; physical: SqlRow },
	) => {
		const sets = input.fields.map((field) => `${quoteIdentifier(field.column)}=?`);
		const versionColumn = quoteIdentifier(context.descriptor.resourceVersionColumn);
		const result = await tx.query(
			`UPDATE ${context.resourceTable}
SET ${sets.join(",")}, ${versionColumn}=?
WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?
	AND typeof(${versionColumn})='text' AND ${versionColumn} COLLATE BINARY=?
	AND EXISTS (
		SELECT 1 FROM ${context.ownerTable}
		WHERE tenant_id=? AND resource_id=? AND incarnation_id=?
	)
RETURNING ${context.idColumn}`,
			[
				...input.values,
				input.intent.postVersion,
				tenantId,
				id,
				input.expectedVersion,
				tenantId,
				id,
				input.intent.incarnationId,
			],
		);
		if (result.rows.length !== 1) throw new ProtectedWritePostconditionError();
		const verify = async () => {
			const after = await load(tx, tenantId, id);
			if (after.row[context.descriptor.resourceVersionColumn] !== input.intent.postVersion)
				throw new ProtectedWritePostconditionError();
			const allowed = new Set([
				...input.fields.map((f) => f.column.toLowerCase()),
				context.descriptor.resourceVersionColumn.toLowerCase(),
			]);
			for (const column of descriptor.target.userColumns)
				if (
					!allowed.has(column.toLowerCase()) &&
					before.physical[column] !== after.physical[column]
				)
					throw new ProtectedWritePostconditionError();
			for (let i = 0; i < input.fields.length; i++) {
				const field = input.fields[i];
				if (!field) throw new Error("Missing managed field");
				const expected = input.values[i];
				if (after.row[field.column] !== expected) throw new ProtectedWritePostconditionError();
				const column = quoteIdentifier(field.column);
				const valid = (
					await tx.query(
						`SELECT typeof(${column})=? AND (${column} COLLATE BINARY) IS (? COLLATE BINARY) AS valid FROM ${context.resourceTable} WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?`,
						[
							expected === null ? "null" : field.codec === "text" ? "text" : "integer",
							expected ?? null,
							tenantId,
							id,
						],
					)
				).rows[0]?.valid;
				if (valid !== 1) throw new ProtectedWritePostconditionError();
			}
			return after;
		};
		return { after: await verify(), verify };
	};
	return Object.freeze({ descriptor, mappingDigest, capture, validate, load, apply });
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
	} else if (value !== null && typeof value === "object") {
		for (const [key, entry] of Object.entries(value)) {
			assertWellFormedStrings(key);
			assertWellFormedStrings(entry);
		}
	}
}
