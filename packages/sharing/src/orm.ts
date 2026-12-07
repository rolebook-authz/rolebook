import { types } from "node:util";
import { trustedResource } from "@rolebook/core";
import { captureUntrusted } from "./delegated-capture.js";
import { captureStackDescriptor } from "./internal/stack.js";

export interface RowMapping {
	readonly type: string;
	readonly id: string;
	readonly ancestors?: readonly { readonly type: string; readonly id: string }[];
	readonly attributes?: Readonly<Record<string, string>>;
}

function identifier(value: unknown): string {
	if (
		typeof value !== "string" ||
		!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value) ||
		["__proto__", "prototype", "constructor"].includes(value)
	)
		throw new TypeError("Expected an explicit column or field name");
	return value;
}

function ownValue(object: object, key: PropertyKey): unknown {
	if (types.isProxy(object)) throw new TypeError("Expected data, received a Proxy");
	const property = Object.getOwnPropertyDescriptor(object, key);
	if (!property || !("value" in property)) throw new TypeError("Expected an own data property");
	return property.value;
}

function record(value: unknown): asserts value is Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		types.isProxy(value) ||
		![null, Object.prototype].includes(Object.getPrototypeOf(value))
	)
		throw new TypeError("Expected a plain record");
}

function captureMapping<T extends RowMapping | DrizzleMapping>(
	value: T,
	keys: readonly string[],
): T {
	const copy = captureUntrusted(value);
	record(copy);
	if (
		Object.keys(copy).some((key) => !keys.includes(key)) ||
		["ancestors", "fields"].some((key) => Object.hasOwn(copy, key) && !Array.isArray(copy[key]))
	)
		throw new TypeError("Invalid ORM mapping");
	return copy as unknown as T;
}

function readId(row: Record<string, unknown>, key: string): string {
	const id = ownValue(row, key);
	if (typeof id !== "string") throw new TypeError("Expected a text resource ID");
	return id;
}

function entries(value: Readonly<Record<string, string>> | undefined) {
	if (value === undefined) return [];
	record(value);
	return Object.entries(value).map(
		([name, column]) => [identifier(name), identifier(column)] as const,
	);
}

/** Capture column keys once, then project only those own data properties from each selected row. */
export function rowResource(mapping: RowMapping) {
	const {
		type,
		id,
		ancestors = [],
		attributes,
	} = captureMapping(mapping, ["type", "id", "ancestors", "attributes"]);
	identifier(type);
	identifier(id);
	const parents = ancestors.map((parent) => ({
		type: identifier(parent.type),
		id: identifier(parent.id),
	}));
	const facts = entries(attributes);
	return (row: Readonly<Record<string, unknown>>) => {
		record(row);
		const values: Record<string, unknown> = Object.create(null);
		for (const [name, column] of facts) {
			const value = ownValue(row, column);
			if (value === undefined) continue;
			const fact = captureUntrusted(value);
			if (fact === undefined) throw new TypeError("Expected a data-only attribute");
			values[name] = fact;
		}
		return trustedResource(
			{ type, id: readId(row, id) },
			parents.map((parent) => ({ type: parent.type, id: readId(row, parent.id) })),
			values,
		);
	};
}

export interface DrizzleMapping {
	readonly dialect: "postgres" | "sqlite";
	readonly resourceType: string;
	readonly sharingTablePrefix: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly resourceVersionColumn: string;
	readonly ancestors?: RowMapping["ancestors"];
	readonly attributes?: RowMapping["attributes"];
	readonly fields?: readonly {
		readonly field: string;
		readonly column: string;
		readonly codec: "text" | "boolean" | "safe-integer";
		readonly nullable?: boolean;
	}[];
}

/** Resolve Drizzle property keys to physical names. The full catalog is used only for drift checks. */
export function descriptorFromDrizzleTable(table: object, explicitMapping: DrizzleMapping) {
	const mapping = captureMapping(explicitMapping, [
		"dialect",
		"resourceType",
		"sharingTablePrefix",
		"tenantColumn",
		"idColumn",
		"resourceVersionColumn",
		"attributes",
		"ancestors",
		"fields",
	]);
	if (
		!/^[a-z][a-z0-9_]{0,127}$/.test(identifier(mapping.resourceType)) ||
		!/^[a-z_][a-z0-9_]*$/.test(identifier(mapping.sharingTablePrefix))
	)
		throw new TypeError("Invalid resource type or sharing table prefix");
	const name = identifier(ownValue(table, Symbol.for("drizzle:Name")));
	const driverKey =
		mapping.dialect === "postgres" ? "PgInlineForeignKeys" : "SQLiteInlineForeignKeys";
	if (
		ownValue(table, Symbol.for("drizzle:IsDrizzleTable")) !== true ||
		!Array.isArray(ownValue(table, Symbol.for(`drizzle:${driverKey}`)))
	)
		throw new TypeError("Expected a Drizzle table of the mapped dialect");
	const rawSchema = ownValue(table, Symbol.for("drizzle:Schema"));
	if (
		!["postgres", "sqlite"].includes(mapping.dialect) ||
		(mapping.dialect === "sqlite" && rawSchema !== undefined)
	)
		throw new TypeError("Invalid Drizzle dialect or schema");
	const schema = identifier(
		rawSchema === undefined ? (mapping.dialect === "postgres" ? "public" : "main") : rawSchema,
	);
	const columns = ownValue(table, Symbol.for("drizzle:Columns"));
	record(columns);
	const catalog = new Map<string, string>();
	const physical = new Set<string>();
	for (const key of Object.keys(columns)) {
		const column = ownValue(columns, key) as object;
		const sqlName = identifier(ownValue(column, "name"));
		if (
			ownValue(table, key) !== column ||
			ownValue(column, "table") !== table ||
			physical.has(sqlName.toLowerCase())
		)
			throw new TypeError("Ambiguous Drizzle column");
		physical.add(sqlName.toLowerCase());
		catalog.set(key, sqlName);
	}
	const resolve = (key: string) => {
		const column = catalog.get(identifier(key));
		if (!column) throw new TypeError("Unknown Drizzle column");
		return column;
	};
	const tenantColumn = resolve(mapping.tenantColumn);
	const idColumn = resolve(mapping.idColumn);
	const resourceVersionColumn = resolve(mapping.resourceVersionColumn);
	const revision = "rolebook_sharing_revision";
	const reserved = [tenantColumn, idColumn, resourceVersionColumn, revision];
	const attributes = Object.fromEntries(
		entries(mapping.attributes).map(([key, col]) => [key, resolve(col)]),
	);
	const ancestors = (mapping.ancestors ?? []).map((parent) => ({
		type: parent.type,
		id: resolve(parent.id),
	}));
	const resourceColumns = [...Object.values(attributes), ...ancestors.map((parent) => parent.id)];
	const fields = (mapping.fields ?? []).map((field) => {
		const column = resolve(field.column);
		if (
			reserved.includes(column) ||
			!["text", "safe-integer", "boolean"].includes(field.codec) ||
			(field.nullable !== undefined && typeof field.nullable !== "boolean")
		)
			throw new TypeError("Invalid writable field");
		return { ...field, field: identifier(field.field), column };
	});
	for (const list of [
		reserved,
		resourceColumns,
		fields.map((f) => f.column),
		fields.map((f) => f.field),
	]) {
		if (new Set(list.map((key) => key.toLowerCase())).size !== list.length)
			throw new TypeError("Duplicate column mapping");
	}
	const userColumns = [...catalog.values()];
	if (physical.has(revision) && !userColumns.includes(revision))
		throw new TypeError("Ambiguous sharing revision column");
	if (!userColumns.includes(revision)) userColumns.push(revision);
	return captureStackDescriptor({
		resourceType: identifier(mapping.resourceType),
		sharingTablePrefix: identifier(mapping.sharingTablePrefix),
		table: mapping.dialect === "postgres" ? `${schema}.${name}` : name,
		tenantColumn,
		idColumn,
		resourceVersionColumn,
		resourceColumns,
		resourceFromRow: rowResource({
			type: mapping.resourceType,
			id: idColumn,
			attributes,
			ancestors,
		}),
		managed: fields.length ? { target: { schema, table: name, userColumns }, fields } : undefined,
	});
}

/** Generate the next application-owned text version before constructing a mutation intent. */
export function nextResourceVersion(): string {
	return crypto.randomUUID();
}
