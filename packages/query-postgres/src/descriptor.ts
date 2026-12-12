import { types } from "node:util";
import { validKey, validText } from "./codecs.js";
import { relationshipTables, validateRelationships, rootEndpoints } from "./relationships.js";
import type { CapturedOptions, Dimension, ObservableColumn } from "./select-types.js";
import { own, record, fields, coreName, pointName } from "./shape.js";
import { qualified } from "./sql.js";
import {
	type AuthorityTable,
	type ColumnCodec,
	type KeyCodec,
	ListError,
	type ListContext,
	type QueryColumn,
	type QueryOptions,
	type DatabaseOptions,
	type QuerySource,
	type RelationshipFact,
	type QueryTable,
	requireSource as check,
} from "./types.js";

export { own, record, fields } from "./shape.js";

// Only the options envelope has opaque references. Bound depth (including
// cycles) and fanout before descending, but allow shared column descriptors.
function copy(value: unknown, depth = 0, budget = { left: 4096 }): unknown {
	check(depth <= 8 && --budget.left >= 0);
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
		return value;
	if (Array.isArray(value)) {
		check(
			Object.getPrototypeOf(value) === Array.prototype &&
				value.length <= 128 &&
				Reflect.ownKeys(value).length === value.length + 1,
		);
		return Object.freeze(
			Array.from({ length: value.length }, (_, i) =>
				copy(own(value, String(i)), depth + 1, budget),
			),
		);
	}
	record(value);
	const keys = Reflect.ownKeys(value);
	check(keys.length <= 16);
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		check(typeof key === "string");
		result[key] = copy(own(value, key), depth + 1, budget);
	}
	return Object.freeze(result);
}

// Custom settings must be in an application-owned namespace. Match the
// PostgreSQL sharing adapter's reserved namespaces as well as pg_*.
const reservedSettings = new Set(["pg", "rolebook", "plpgsql"]);
const unsafe = new Set(["constructor", "prototype", "__proto__"]);
export function logical(s: unknown): asserts s is string {
	check(
		typeof s === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(s) && !unsafe.has(s) && !reserved(s),
	);
}
function reserved(s: string) {
	return s.startsWith("pg_") || s === "information_schema";
}
function physical(s: string) {
	check(validText(s, 63) && Buffer.byteLength(s) <= 63);
}
function unique<T>(xs: readonly T[], max: number, name: (item: T) => string) {
	check(Array.isArray(xs) && xs.length <= max && new Set(xs.map(name)).size === xs.length);
}

const keys = ["text", "int4", "int8", "uuid"] as const;
const scalars: readonly ColumnCodec[] = [
	...keys,
	"boolean",
	"enum",
	"numeric",
	"date",
	"timestamptz",
];
const all = [...scalars, "jsonb"] as const;

export interface Mapping extends QueryColumn {
	readonly required: boolean;
	readonly point: "id" | "fact" | undefined;
}

// Derive the proof obligations once from all uses, including unread facts.
export function mappings(
	t:
		| QuerySource
		| AuthorityTable
		| Dimension
		| RelationshipFact
		| (QueryTable & { readonly ready: string }),
): Mapping[] {
	const columns = new Map<string, Mapping>();
	function add(
		c: QueryColumn,
		allowed: readonly ColumnCodec[],
		required = false,
		point?: Mapping["point"],
	) {
		fields(c, "name", "codec");
		physical(c.name);
		const previous = columns.get(c.name);
		check(allowed.includes(c.codec) && (!previous || previous.codec === c.codec));
		columns.set(c.name, {
			...c,
			required: required || !!previous?.required,
			point: previous?.point === "id" ? "id" : (point ?? previous?.point),
		});
	}
	add(t.tenant, keys, true);
	if ("ready" in t) {
		add({ name: t.ready, codec: "boolean" }, all, true);
	} else if ("left" in t) {
		add(t.left, keys, true);
		if (t.scalar)
			add(
				t.scalar.column,
				t.scalar.as === "id" ? ["int4", "int8"] : ["text", "uuid", "enum", "boolean"],
				false,
				"fact",
			);
		if (t.right !== undefined) add(t.right, keys, true);
		for (const term of t.terms ?? []) add(term.column, scalars);
		for (const time of [t.starts, t.expires])
			if (time !== undefined) add(time.column, ["timestamptz"]);
	} else if ("columns" in t) {
		for (const c of t.columns) add(c, all);
	} else {
		add(t.key, keys, true, "id");
		if ("ancestors" in t) {
			for (const c of rootEndpoints(t)) add(c, keys, true, "id");
			if ("jsonb" in t.ancestors) add({ name: t.ancestors.jsonb, codec: "jsonb" }, all);
			else for (const a of t.ancestors) add(a.id, keys, true, "id");
			for (const f of t.facts) {
				add(
					f.value,
					f.as === "id" ? ["int4", "int8"] : ["text", "uuid", "enum", "boolean", "jsonb"],
					false,
					"fact",
				);
				if (f.present !== undefined) add({ name: f.present, codec: "boolean" }, all, true);
			}
		}
		for (const o of t.observable) add(o.column, scalars);
	}
	return [...columns.values()];
}

function observables(columns: readonly ObservableColumn[], select: boolean) {
	unique(columns, 32, (o) => o.name);
	for (const o of columns) {
		fields(o, "name", "column", ...(select ? ["aggregates", "searchConfig"] : []));
		logical(o.name);
		if (o.searchConfig !== undefined) {
			const { schema, name } = o.searchConfig;
			fields(o.searchConfig, "schema", "name");
			physical(schema);
			physical(name);
			check(o.column.codec === "text" && (schema === "pg_catalog" || !reserved(schema)));
		}
		if (o.aggregates !== undefined) {
			unique(o.aggregates, 3, (a) => a);
			for (const fn of o.aggregates) {
				const codec = o.column.codec;
				check(
					(fn === "sum" || fn === "min" || fn === "max") &&
						(codec === "int4" ||
							codec === "int8" ||
							codec === "numeric" ||
							(fn !== "sum" && (codec === "date" || codec === "timestamptz"))),
				);
			}
		}
	}
}

function captureDimensions(input: unknown, source: QuerySource) {
	// Allow 16 full registries with 32 annotated observables each.
	const dimensions = copy(input, 0, { left: 8192 }) as readonly Dimension[];
	unique(dimensions, 16, (d) => d.name);
	for (const d of dimensions) {
		fields(d, "name", "schema", "table", "tenant", "key", "from", "observable");
		const fk = source.observable.find((o) => o.name === d.from);
		check(
			d.name !== "root" &&
				d.tenant.codec === source.tenant.codec &&
				d.key.name !== d.tenant.name &&
				fk &&
				fk.column.codec === d.key.codec,
		);
		observables(d.observable, true);
	}
	return dimensions;
}

function validateSource(s: QuerySource, select: boolean) {
	fields(
		s,
		"name",
		"revision",
		"schema",
		"table",
		"tenant",
		"key",
		"type",
		"permission",
		"ancestors",
		"orders",
		"facts",
		"relationships",
		"observable",
	);
	check(validText(s.revision, 128) && s.key.name !== s.tenant.name);
	pointName(s.type);
	check(typeof s.permission === "string" && s.permission.startsWith(`${s.type}:`));
	coreName(s.permission.slice(s.type.length + 1));
	if (Array.isArray(s.ancestors)) {
		check(s.ancestors.length <= 16);
		for (const a of s.ancestors) {
			fields(a, "type", "id");
			pointName(a.type);
		}
	} else {
		fields(s.ancestors, "jsonb");
		check("jsonb" in s.ancestors);
	}
	unique(s.facts, 64, (f) => f.fact);
	for (const f of s.facts) {
		fields(f, "fact", "value", "present", "as");
		pointName(f.fact);
		check(f.fact !== "id" && f.fact !== "type" && (f.as === undefined || f.as === "id"));
	}
	validateRelationships(s);
	observables(s.observable, select);
	const orders = s.orders ?? [];
	unique(orders, 16, (o) => o.name);
	for (const o of orders) {
		fields(o, "name", "parts", "cursorBytes");
		logical(o.name);
		check(o.name !== "key_asc" && [1024, 2048, 8192, 65536].includes(o.cursorBytes ?? 2048));
		unique(o.parts, 8, (p) => {
			fields(p, "column", "direction", "nulls");
			check(["asc", "desc"].includes(p.direction) && ["first", "last"].includes(p.nulls));
			const col = s.observable.find((x) => x.name === p.column);
			check(col && col.column.name !== s.key.name);
			return col.column.name;
		});
		check(o.parts.length > 0);
	}
}

function poolConnects(pool: unknown) {
	check(typeof pool === "object" && pool !== null);
	for (let proto: object | null = pool; proto; proto = Object.getPrototypeOf(proto)) {
		check(!types.isProxy(proto));
		const d = Object.getOwnPropertyDescriptor(proto, "connect");
		if (d) return typeof d.value === "function" && !types.isProxy(d.value);
	}
	return false;
}

export function captureOptions(value: unknown, database?: false): Required<QueryOptions>;
export function captureOptions(
	value: unknown,
	database: "either",
): Required<QueryOptions | DatabaseOptions>;
export function captureOptions(value: unknown, database: true): Required<DatabaseOptions>;
export function captureOptions(
	value: unknown,
	database: boolean | "either" = false,
): Required<QueryOptions> | Required<DatabaseOptions> {
	return capture(value, database, false);
}

export function captureRegistration(
	value: unknown,
): CapturedOptions | Required<QueryOptions | DatabaseOptions> {
	record(value);
	return Object.hasOwn(value, "dimensions")
		? captureSelectOptions(value)
		: captureOptions(value, "either");
}

export function captureSelectOptions(value: unknown): CapturedOptions {
	return capture(value, "either", true) as CapturedOptions;
}

function capture(value: unknown, database: boolean | "either", select: boolean) {
	try {
		if (database === "either") {
			record(value);
			database = own(value, "mode") === "database";
		}
		fields(
			value,
			"pool",
			"resolve",
			"source",
			"authorityTables",
			"tenantSetting",
			"mode",
			...(database ? ["strategy", "equalityFacts"] : ["scanBudget"]),
			"cursorKey",
			...(select ? ["dimensions", "selectCursorBytes"] : []),
		);
		const captured: Record<string, unknown> = Object.create(null);
		// fields rejected symbols. Include hidden names here so own rejects
		// malformed optional slots instead of silently applying their defaults.
		for (const k of Object.getOwnPropertyNames(value)) captured[k] = own(value as object, k);
		const {
			pool,
			resolve,
			cursorKey,
			tenantSetting = "app.tenant_id",
			scanBudget = 10000,
			selectCursorBytes = 2048,
			mode,
		} = captured;
		check(
			(database
				? mode === "database" &&
					(captured.strategy === "occurring" ||
						captured.strategy === "domain" ||
						captured.strategy === "auto")
				: mode === "checked") &&
				poolConnects(pool) &&
				typeof resolve === "function",
		);
		check(types.isUint8Array(cursorKey) && Reflect.ownKeys(cursorKey).length === 32);
		const key = new Uint8Array(cursorKey);
		check(key.length === 32);
		check(
			typeof tenantSetting === "string" &&
				/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(tenantSetting) &&
				!tenantSetting.startsWith("pg_") &&
				!reservedSettings.has(tenantSetting.slice(0, tenantSetting.indexOf("."))),
		);
		check(
			typeof scanBudget === "number" &&
				Number.isSafeInteger(scanBudget) &&
				scanBudget >= 1 &&
				scanBudget <= 1000000,
		);
		const source = copy(captured.source, 0, { left: 40960 }) as QuerySource;
		const authorityTables = copy(captured.authorityTables) as readonly AuthorityTable[];
		validateSource(source, select);
		const dimensions = select ? captureDimensions(captured.dimensions, source) : [];
		check(
			selectCursorBytes === 1024 ||
				selectCursorBytes === 2048 ||
				selectCursorBytes === 8192 ||
				selectCursorBytes === 65536,
		);
		unique(authorityTables, 16, (t) => t.name);
		for (const t of authorityTables) {
			fields(t, "schema", "table", "tenant", "name", "columns");
			unique(t.columns, 32, (c) => c.name);
		}
		const codecs = new Map<string, ColumnCodec>();
		const extra = relationshipTables(source);
		const tenants = new Map(extra.map((t) => [qualified(t), t.tenant.name]));
		for (const t of [source, ...authorityTables, ...dimensions, ...extra]) {
			if ("name" in t) logical(t.name);
			check(!tenants.has(qualified(t)) || tenants.get(qualified(t)) === t.tenant.name);
			physical(t.schema);
			physical(t.table);
			check(!reserved(t.schema));
			for (const c of mappings(t)) {
				const id = JSON.stringify([qualified(t), c.name]);
				check(!codecs.has(id) || codecs.get(id) === c.codec);
				codecs.set(id, c.codec);
			}
		}
		const common = {
			...(select ? { dimensions, selectCursorBytes } : {}),
			pool,
			resolve,
			cursorKey: key,
			source,
			authorityTables,
			tenantSetting,
		} as Omit<Required<QueryOptions>, "mode" | "scanBudget">;
		if (!database) return Object.freeze({ ...common, scanBudget, mode: "checked" as const });
		const names = copy(
			Object.hasOwn(captured, "equalityFacts") ? captured.equalityFacts : [],
		) as readonly string[];
		unique(names, 64, (name) => name);
		for (const name of names) {
			const value =
				source.facts.find((f) => f.fact === name)?.value ??
				source.relationships?.find((e) => e.fact === name)?.scalar?.column;
			check(value && (keys as readonly ColumnCodec[]).includes(value.codec));
		}
		return Object.freeze({
			...common,
			mode: "database" as const,
			strategy: captured.strategy as DatabaseOptions["strategy"],
			equalityFacts: Object.freeze([...names].sort()),
		});
	} catch {
		throw new ListError("SOURCE_INVALID");
	}
}

export function captureContext(input: unknown, tenantCodec: KeyCodec): ListContext {
	try {
		check(!types.isProxy(input));
		const ctx = copy(input) as ListContext;
		fields(ctx, "tenant", "actor", "session");
		fields(ctx.actor, "type", "id");
		coreName(ctx.actor.type);
		check(
			validKey("text", ctx.actor.id) &&
				validKey(tenantCodec, ctx.tenant) &&
				validText(ctx.session, 128),
		);
		return ctx;
	} catch {
		throw new ListError("REQUEST_INVALID");
	}
}
