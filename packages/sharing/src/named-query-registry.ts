/**
 * Named authorized queries: registry, binding and request capture, canonicalization, digests and
 * the total candidate order. Everything here is synchronous, driver-neutral and side-effect free.
 * Every input is read through own data property descriptors only, never through getters, and is
 * copied into frozen null-prototype containers before any check, so a later change to a caller's
 * object cannot change what was validated.
 */
import { createHash } from "node:crypto";
import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import type { ColumnType, QueryFilterOperator, QueryScalar } from "./named-query-types.js";
import type { SharingResourceConfigurations } from "./types.js";

export const NAMED_QUERY_LIMITS = Object.freeze({
	queries: 64,
	filterNames: 16,
	definitionBytes: 64 * 1024,
	registryBytes: 1024 * 1024,
	requestBytes: 16 * 1024,
	requestDepth: 8,
	requestNodes: 512,
	predicates: 16,
	inValues: 32,
	valueUnits: 512,
	idUnits: 128,
	sessionBindingUnits: 128,
	defaultLimit: 25,
	maxLimit: 100,
});

/** Query, version, schema version, environment and filter names. */
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Unqualified SQL identifiers: tables and columns. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** Core's policy-name grammar, which a context key must satisfy to bind. */
const CONTEXT_KEY = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const RESERVED_CONTEXT_KEYS = new Set(["tenantId", "sharingRevision"]);
const COLUMN_TYPES: ReadonlySet<string> = new Set(["integer", "string", "boolean"]);
const OPERATORS: ReadonlySet<string> = new Set(["eq", "in", "gt", "gte", "lt", "lte", "isNull"]);
const RANGE_OPERATORS: ReadonlySet<string> = new Set(["gt", "gte", "lt", "lte"]);

/** Core's runtime snapshot bounds for a binding context. */
const CONTEXT_BOUNDS = Object.freeze({ depth: 16, nodes: 1024, keys: 64, array: 128, string: 512 });
/** Keys and nodes the reserved `tenantId` and `sharingRevision` add when a check binds. */
const RESERVED_CONTEXT_ROOM = 2;

export const nameGrammar = (value: unknown): value is string =>
	typeof value === "string" && NAME.test(value);

const identifierGrammar = (value: unknown): value is string =>
	typeof value === "string" && IDENTIFIER.test(value);

/**
 * The strict string profile of this query surface: well-formed UTF-16 (no unpaired surrogate),
 * no C0 control character and no DEL. Other APIs keep their own, looser profiles.
 */
export function strictString(value: unknown, maxUnits: number): value is string {
	if (typeof value !== "string" || value.length > maxUnits) return false;
	for (let index = 0; index < value.length; index += 1) {
		const unit = value.charCodeAt(index);
		if (unit < 0x20 || unit === 0x7f) return false;
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			index += 1;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
	}
	return true;
}

/** An opaque ID (1 to 128 units) in the strict profile: tenants, actors and resource IDs. */
export function strictId(value: unknown): value is string {
	return validOpaqueId(value) && strictString(value, NAMED_QUERY_LIMITS.idUnits);
}

/**
 * Binary UTF-8 order of two well-formed strings, which is code point order. UTF-16 code unit order
 * differs only where a supplementary character (a surrogate pair) meets a BMP character at or above
 * U+E000; the pair is the larger code point.
 */
export function compareUtf8(left: string, right: string): number {
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const a = left.charCodeAt(index);
		const b = right.charCodeAt(index);
		if (a === b) continue;
		const aSurrogate = a >= 0xd800 && a <= 0xdfff;
		const bSurrogate = b >= 0xd800 && b <= 0xdfff;
		if (aSurrogate !== bSurrogate) return aSurrogate ? 1 : -1;
		return a < b ? -1 : 1;
	}
	return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

/** The registered type's order: integers numerically, strings UTF-8 binary, `false < true`. */
export function compareScalars(type: ColumnType, left: QueryScalar, right: QueryScalar): number {
	if (type === "string") return compareUtf8(left as string, right as string);
	const a = type === "boolean" ? Number(left) : (left as number);
	const b = type === "boolean" ? Number(right) : (right as number);
	return a === b ? 0 : a < b ? -1 : 1;
}

/** A non-null scalar of the registered type within this profile's bounds, `-0` read as `0`. */
export function typedScalar(type: ColumnType, value: unknown): QueryScalar | undefined {
	switch (type) {
		case "integer":
			return typeof value === "number" && Number.isSafeInteger(value)
				? Object.is(value, -0)
					? 0
					: value
				: undefined;
		case "string":
			return strictString(value, NAMED_QUERY_LIMITS.valueUnits) ? value : undefined;
		case "boolean":
			return typeof value === "boolean" ? value : undefined;
	}
}

export function sha256Json(value: unknown): string {
	return createHash("sha256").update(canonicalValueJson(value), "utf8").digest("hex");
}

/* ------------------------------------------------------------------------------------------ */
/* Descriptor-safe capture                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** Own enumerable data properties of a plain object, or `undefined` for anything else. */
function ownRecord(value: unknown, maxKeys: number): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
		PropertyKey,
		PropertyDescriptor
	>;
	const keys = Reflect.ownKeys(descriptors);
	if (keys.length > maxKeys) return undefined;
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string") return undefined;
		const descriptor = descriptors[key];
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
		result[key] = descriptor.value;
	}
	return result;
}

/** The elements of a dense array of data properties, or `undefined` for anything else. */
function ownArray(value: unknown, maxLength: number): unknown[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	const length: unknown = lengthDescriptor?.value;
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length > maxLength)
		return undefined;
	const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
		PropertyKey,
		PropertyDescriptor
	>;
	if (Reflect.ownKeys(descriptors).length !== length + 1) return undefined;
	const result: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = descriptors[String(index)];
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
		result.push(descriptor.value);
	}
	return result;
}

/** Whether a captured record has exactly the required keys plus only allowed optional ones. */
function exactKeys(
	record: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[] = [],
): boolean {
	const keys = Object.keys(record);
	for (const key of required) if (!Object.hasOwn(record, key)) return false;
	return keys.every((key) => required.includes(key) || optional.includes(key));
}

interface JsonBounds {
	readonly depth: number;
	readonly nodes: number;
	readonly keys: number;
	readonly array: number;
	/** Longest string, in UTF-16 units; `undefined` leaves strings to the caller's own checks. */
	readonly string?: number;
	/** Whether object keys must satisfy Core's context-key grammar. */
	readonly safeKeys: boolean;
}

/**
 * Copy a JSON-like value into frozen null-prototype containers within `bounds`, or throw. Numbers
 * must be finite and `-0` becomes `0`; `undefined`, functions, symbols, bigints, cycles, accessors,
 * sparse arrays and non-plain objects are refused.
 */
function captureJson(value: unknown, bounds: JsonBounds): unknown {
	let nodes = 0;
	const seen = new Set<object>();
	const visit = (current: unknown, depth: number): unknown => {
		if (depth > bounds.depth) throw new TypeError("depth");
		nodes += 1;
		if (nodes > bounds.nodes) throw new TypeError("nodes");
		if (current === null || typeof current === "boolean") return current;
		if (typeof current === "string") {
			if (bounds.string !== undefined && current.length > bounds.string)
				throw new TypeError("string");
			return current;
		}
		if (typeof current === "number") {
			if (!Number.isFinite(current)) throw new TypeError("number");
			return Object.is(current, -0) ? 0 : current;
		}
		if (typeof current !== "object") throw new TypeError("value");
		if (seen.has(current)) throw new TypeError("cycle");
		seen.add(current);
		try {
			if (Array.isArray(current)) {
				const items = ownArray(current, bounds.array);
				if (!items) throw new TypeError("array");
				return Object.freeze(items.map((item) => visit(item, depth + 1)));
			}
			const record = ownRecord(current, bounds.keys);
			if (!record) throw new TypeError("object");
			const result: Record<string, unknown> = Object.create(null);
			for (const key of Object.keys(record)) {
				if (bounds.safeKeys && (!CONTEXT_KEY.test(key) || UNSAFE_KEYS.has(key)))
					throw new TypeError("key");
				result[key] = visit(record[key], depth + 1);
			}
			return Object.freeze(result);
		} finally {
			seen.delete(current);
		}
	};
	return visit(value, 0);
}

function utf8Bytes(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/* ------------------------------------------------------------------------------------------ */
/* Registry                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface CapturedFilterColumn {
	readonly column: string;
	readonly type: ColumnType;
	readonly operators: readonly QueryFilterOperator[];
	readonly disclosable: true;
}

export interface CapturedQueryDefinition {
	readonly name: string;
	readonly version: string;
	readonly resourceType: string;
	readonly action: string;
	readonly schemaVersion: string;
	readonly table: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly filters: Readonly<Record<string, CapturedFilterColumn>>;
	readonly sort: {
		readonly column: string;
		readonly type: ColumnType;
		readonly direction: "asc" | "desc";
		readonly nulls: "first" | "last";
		readonly disclosable: true;
	};
}

/** A registered query with everything a page needs precomputed at construction. */
export interface CompiledQuery {
	readonly definition: CapturedQueryDefinition;
	/** SHA-256 of the canonical JSON of the captured declarative definition. */
	readonly queryDigest: string;
	/** Every distinct filter column with its registered type, in first-declared order. */
	readonly filterColumns: readonly { readonly column: string; readonly type: ColumnType }[];
}

const DEFINITION_KEYS = [
	"name",
	"version",
	"resourceType",
	"action",
	"schemaVersion",
	"table",
	"tenantColumn",
	"idColumn",
	"filters",
	"sort",
] as const;

function captureFilterColumn(value: unknown): CapturedFilterColumn | undefined {
	const record = ownRecord(value, 8);
	if (!record || !exactKeys(record, ["column", "type", "operators", "disclosable"]))
		return undefined;
	const { column, type, disclosable } = record;
	if (!identifierGrammar(column) || typeof type !== "string" || !COLUMN_TYPES.has(type))
		return undefined;
	if (disclosable !== true) return undefined;
	const operators = ownArray(record.operators, OPERATORS.size);
	if (!operators || operators.length === 0) return undefined;
	const seen = new Set<string>();
	for (const operator of operators) {
		if (typeof operator !== "string" || !OPERATORS.has(operator) || seen.has(operator))
			return undefined;
		if (type === "boolean" && RANGE_OPERATORS.has(operator)) return undefined;
		seen.add(operator);
	}
	return Object.freeze({
		column,
		type: type as ColumnType,
		operators: Object.freeze(operators as QueryFilterOperator[]),
		disclosable: true,
	});
}

function captureSort(value: unknown): CapturedQueryDefinition["sort"] | undefined {
	const record = ownRecord(value, 8);
	if (!record || !exactKeys(record, ["column", "type", "direction", "nulls", "disclosable"]))
		return undefined;
	const { column, type, direction, nulls, disclosable } = record;
	if (
		!identifierGrammar(column) ||
		typeof type !== "string" ||
		!COLUMN_TYPES.has(type) ||
		(direction !== "asc" && direction !== "desc") ||
		(nulls !== "first" && nulls !== "last") ||
		disclosable !== true
	)
		return undefined;
	return Object.freeze({
		column,
		type: type as ColumnType,
		direction,
		nulls,
		disclosable: true,
	});
}

/** Capture one definition; `undefined` for anything outside the registration contract. */
export function captureQueryDefinition(value: unknown): CapturedQueryDefinition | undefined {
	const record = ownRecord(value, DEFINITION_KEYS.length);
	if (!record || !exactKeys(record, DEFINITION_KEYS)) return undefined;
	const { name, version, resourceType, action, schemaVersion, table, tenantColumn, idColumn } =
		record;
	if (
		!nameGrammar(name) ||
		!nameGrammar(version) ||
		!nameGrammar(schemaVersion) ||
		!validOpaqueId(resourceType) ||
		!validOpaqueId(action) ||
		!identifierGrammar(table) ||
		!identifierGrammar(tenantColumn) ||
		!identifierGrammar(idColumn) ||
		tenantColumn === idColumn
	)
		return undefined;
	const filterRecord = ownRecord(record.filters, NAMED_QUERY_LIMITS.filterNames);
	if (!filterRecord) return undefined;
	const filters: Record<string, CapturedFilterColumn> = Object.create(null);
	for (const filterName of Object.keys(filterRecord)) {
		if (!nameGrammar(filterName)) return undefined;
		const filter = captureFilterColumn(filterRecord[filterName]);
		if (!filter) return undefined;
		filters[filterName] = filter;
	}
	const sort = captureSort(record.sort);
	if (!sort) return undefined;
	// One column has one codec: aliases, the sort, and the key columns must agree on its type.
	const columnTypes = new Map<string, ColumnType>([
		[tenantColumn, "string"],
		[idColumn, "string"],
	]);
	for (const entry of [...Object.values(filters), sort]) {
		const known = columnTypes.get(entry.column);
		if (known !== undefined && known !== entry.type) return undefined;
		columnTypes.set(entry.column, entry.type);
	}
	return Object.freeze({
		name,
		version,
		resourceType,
		action,
		schemaVersion,
		table,
		tenantColumn,
		idColumn,
		filters: Object.freeze(filters),
		sort,
	});
}

/**
 * Validate and capture the whole registry against the sharing definition's resource catalog.
 * `undefined` for any violation; the caller turns that into `QueryConfigurationError`.
 */
export function compileRegistry(
	value: unknown,
	catalog: SharingResourceConfigurations,
): ReadonlyMap<string, CompiledQuery> | undefined {
	const items = ownArray(value, NAMED_QUERY_LIMITS.queries);
	if (!items || items.length === 0) return undefined;
	const registry = new Map<string, CompiledQuery>();
	const definitions: CapturedQueryDefinition[] = [];
	for (const item of items) {
		const definition = captureQueryDefinition(item);
		if (!definition || registry.has(definition.name)) return undefined;
		const configuration = Object.hasOwn(catalog, definition.resourceType)
			? catalog[definition.resourceType]
			: undefined;
		if (!configuration || !Object.hasOwn(configuration.actions, definition.action))
			return undefined;
		const json = canonicalValueJson(definition);
		if (utf8Bytes(json) > NAMED_QUERY_LIMITS.definitionBytes) return undefined;
		const filterColumns: { column: string; type: ColumnType }[] = [];
		for (const filter of Object.values(definition.filters))
			if (!filterColumns.some((entry) => entry.column === filter.column))
				filterColumns.push(Object.freeze({ column: filter.column, type: filter.type }));
		registry.set(
			definition.name,
			Object.freeze({
				definition,
				queryDigest: sha256Json(definition),
				filterColumns: Object.freeze(filterColumns),
			}),
		);
		definitions.push(definition);
	}
	if (utf8Bytes(canonicalValueJson(definitions)) > NAMED_QUERY_LIMITS.registryBytes)
		return undefined;
	return registry;
}

/* ------------------------------------------------------------------------------------------ */
/* Trusted tenant binding                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface CapturedQueryBinding {
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly context: Readonly<Record<string, unknown>>;
	readonly sessionBinding: string;
	readonly contextDigest: string;
	readonly sessionDigest: string;
}

/** Capture a `forTenant` binding; `undefined` for any violation. */
export function captureQueryBinding(value: unknown): CapturedQueryBinding | undefined {
	try {
		const record = ownRecord(value, 4);
		if (!record || !exactKeys(record, ["tenantId", "actor", "sessionBinding"], ["context"]))
			return undefined;
		const { tenantId, sessionBinding } = record;
		const actorRecord = ownRecord(record.actor, 2);
		if (
			!strictId(tenantId) ||
			!actorRecord ||
			!exactKeys(actorRecord, ["type", "id"]) ||
			!strictId(actorRecord.type) ||
			!strictId(actorRecord.id) ||
			typeof sessionBinding !== "string" ||
			sessionBinding.length === 0 ||
			!strictString(sessionBinding, NAMED_QUERY_LIMITS.sessionBindingUnits)
		)
			return undefined;
		const provided = record.context === undefined ? {} : record.context;
		if (ownRecord(provided, CONTEXT_BOUNDS.keys - RESERVED_CONTEXT_ROOM) === undefined)
			return undefined;
		const context = captureJson(provided, {
			depth: CONTEXT_BOUNDS.depth,
			nodes: CONTEXT_BOUNDS.nodes - RESERVED_CONTEXT_ROOM,
			keys: CONTEXT_BOUNDS.keys,
			array: CONTEXT_BOUNDS.array,
			string: CONTEXT_BOUNDS.string,
			safeKeys: true,
		}) as Readonly<Record<string, unknown>>;
		for (const key of Object.keys(context)) if (RESERVED_CONTEXT_KEYS.has(key)) return undefined;
		const actor = Object.freeze({ type: actorRecord.type, id: actorRecord.id });
		return Object.freeze({
			tenantId,
			actor,
			context,
			sessionBinding,
			contextDigest: sha256Json({ tenantId, context }),
			sessionDigest: sha256Json(sessionBinding),
		});
	} catch {
		return undefined;
	}
}

/* ------------------------------------------------------------------------------------------ */
/* Request                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export type NormalizedPredicate =
	| {
			readonly field: string;
			readonly op: "eq" | "gt" | "gte" | "lt" | "lte";
			readonly value: QueryScalar;
	  }
	| { readonly field: string; readonly op: "in"; readonly value: readonly QueryScalar[] }
	| { readonly field: string; readonly op: "isNull"; readonly value: boolean };

export interface CapturedRequest {
	readonly name: string;
	readonly filters: readonly unknown[];
	readonly limit: number;
	readonly cursor?: string;
}

/**
 * Capture the request envelope: exact own keys, the 16 KiB / depth 8 / 512 node bounds, and the
 * limit. Explicit `undefined` in an optional top-level slot reads as omitted, as Core's optional
 * top-level slots do. A cursor that is present must be a string; its contents are checked later.
 */
export function captureRequest(value: unknown): CapturedRequest | undefined {
	try {
		const record = ownRecord(value, 4);
		if (!record || !exactKeys(record, ["name"], ["filters", "limit", "cursor"])) return undefined;
		const envelope: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(record))
			if (record[key] !== undefined) envelope[key] = record[key];
		const captured = captureJson(envelope, {
			depth: NAMED_QUERY_LIMITS.requestDepth,
			nodes: NAMED_QUERY_LIMITS.requestNodes,
			keys: 4,
			array: NAMED_QUERY_LIMITS.requestNodes,
			safeKeys: false,
		}) as Record<string, unknown>;
		if (utf8Bytes(canonicalValueJson(captured)) > NAMED_QUERY_LIMITS.requestBytes) return undefined;
		const { name, limit = NAMED_QUERY_LIMITS.defaultLimit, cursor } = captured;
		if (typeof name !== "string") return undefined;
		const filters = captured.filters === undefined ? [] : captured.filters;
		if (!Array.isArray(filters) || filters.length > NAMED_QUERY_LIMITS.predicates) return undefined;
		if (
			typeof limit !== "number" ||
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > NAMED_QUERY_LIMITS.maxLimit
		)
			return undefined;
		if (cursor !== undefined && typeof cursor !== "string") return undefined;
		return Object.freeze({
			name,
			filters: filters as readonly unknown[],
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
	} catch {
		return undefined;
	}
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Validate the predicates against the selected query and put them in canonical order: by field,
 * operator, then canonical value JSON in UTF-16 order; `in` values in typed order. An exact
 * duplicate, after `-0` normalization, is invalid, as is a duplicate `in` value. Nothing is
 * deduplicated or simplified. `undefined` means `INVALID_REQUEST`.
 */
export function normalizePredicates(
	compiled: CompiledQuery,
	predicates: readonly unknown[],
): readonly NormalizedPredicate[] | undefined {
	const { filters } = compiled.definition;
	const normalized: {
		predicate: NormalizedPredicate;
		key: string;
		field: string;
		op: string;
		valueJson: string;
	}[] = [];
	for (const raw of predicates) {
		const record = ownRecord(raw, 3);
		if (!record || !exactKeys(record, ["field", "op", "value"])) return undefined;
		const { field, op, value } = record;
		if (typeof field !== "string" || typeof op !== "string" || !Object.hasOwn(filters, field))
			return undefined;
		const filter = filters[field] as CapturedFilterColumn;
		if (!(filter.operators as readonly string[]).includes(op)) return undefined;
		let predicate: NormalizedPredicate;
		if (op === "isNull") {
			if (typeof value !== "boolean") return undefined;
			predicate = Object.freeze({ field, op, value });
		} else if (op === "in") {
			if (!Array.isArray(value)) return undefined;
			if (value.length < 1 || value.length > NAMED_QUERY_LIMITS.inValues) return undefined;
			const items: QueryScalar[] = [];
			for (const item of value) {
				const scalar = typedScalar(filter.type, item);
				if (scalar === undefined) return undefined;
				items.push(scalar);
			}
			items.sort((a, b) => compareScalars(filter.type, a, b));
			for (let index = 1; index < items.length; index += 1)
				if (
					compareScalars(
						filter.type,
						items[index - 1] as QueryScalar,
						items[index] as QueryScalar,
					) === 0
				)
					return undefined;
			predicate = Object.freeze({ field, op, value: Object.freeze(items) });
		} else {
			if (RANGE_OPERATORS.has(op) && filter.type === "boolean") return undefined;
			const scalar = typedScalar(filter.type, value);
			if (scalar === undefined) return undefined;
			predicate = Object.freeze({
				field,
				op: op as "eq" | "gt" | "gte" | "lt" | "lte",
				value: scalar,
			});
		}
		const valueJson = canonicalValueJson(predicate.value);
		normalized.push({
			predicate,
			key: canonicalValueJson(predicate),
			field,
			op,
			valueJson,
		});
	}
	normalized.sort(
		(a, b) =>
			compareText(a.field, b.field) ||
			compareText(a.op, b.op) ||
			compareText(a.valueJson, b.valueJson),
	);
	for (let index = 1; index < normalized.length; index += 1)
		if (
			(normalized[index - 1] as { key: string }).key === (normalized[index] as { key: string }).key
		)
			return undefined;
	return Object.freeze(normalized.map((entry) => entry.predicate));
}

/** Whether a row's (already typed) column value satisfies one normalized predicate. */
export function predicateHolds(
	type: ColumnType,
	predicate: NormalizedPredicate,
	value: QueryScalar | null,
): boolean {
	if (predicate.op === "isNull") return predicate.value ? value === null : value !== null;
	if (value === null) return false;
	if (predicate.op === "in")
		return predicate.value.some((candidate) => compareScalars(type, candidate, value) === 0);
	const order = compareScalars(type, value, predicate.value);
	switch (predicate.op) {
		case "eq":
			return order === 0;
		case "gt":
			return order > 0;
		case "gte":
			return order >= 0;
		case "lt":
			return order < 0;
		case "lte":
			return order <= 0;
	}
}

/* ------------------------------------------------------------------------------------------ */
/* Total candidate order                                                                       */
/* ------------------------------------------------------------------------------------------ */

/** A position in the scan: the sort value (absent when null) and the resource ID. */
export interface CandidatePosition {
	readonly null: boolean;
	readonly value?: QueryScalar;
	readonly id: string;
}

/**
 * The total key order of a query: null rank (nulls first: null 0, value 1; nulls last: reversed),
 * then the value in the declared direction, then the resource ID in ascending UTF-8 binary order
 * whatever the direction. Negative when `left` comes first.
 */
export function compareCandidatePositions(
	sort: CapturedQueryDefinition["sort"],
	left: CandidatePosition,
	right: CandidatePosition,
): number {
	if (left.null !== right.null) {
		const leftRank = left.null === (sort.nulls === "first") ? 0 : 1;
		return leftRank === 0 ? -1 : 1;
	}
	if (!left.null) {
		const order = compareScalars(sort.type, left.value as QueryScalar, right.value as QueryScalar);
		if (order !== 0) return sort.direction === "asc" ? order : -order;
	}
	return compareUtf8(left.id, right.id);
}
