import { createHash } from "node:crypto";
import { types } from "node:util";
import { canonicalValueJson } from "@rolebook/core";
import { validText } from "./codecs.js";
import { captureContext, fields, logical, own, record } from "./descriptor.js";
import { capturePage, captureRequest } from "./request.js";
import type { Aggregate, CapturedOptions, Dimension, ObservableColumn } from "./select-types.js";
import { ListError, type KeyCodec, type ListQuery, type Scalar } from "./types.js";
import { validLiteral } from "./wire.js";

type Operation = "select" | "aggregate" | "projectPage";
export interface Field {
	readonly kind: "field";
	readonly name: string;
	readonly namespace: string;
	readonly observable: ObservableColumn;
}
export type Expression =
	| Field
	| { readonly kind: "rank"; readonly name: string }
	| { readonly kind: "count"; readonly name: string }
	| { readonly kind: Aggregate; readonly name: string; readonly field: Field };
export interface Order {
	readonly expression: Expression | { readonly kind: "key"; readonly name: "key" };
	readonly direction: "asc" | "desc";
	readonly nulls: "first" | "last";
}

function check(ok: unknown): asserts ok {
	if (!ok) throw new ListError("REQUEST_INVALID");
}

// Shallow snapshots only. Each slot is then consumed by a bounded grammar
// production. Nothing caller-owned is retained in the tree.
function slots(input: unknown, ...keys: string[]) {
	fields(input, ...keys);
	const result: Record<string, unknown> = Object.create(null);
	for (const key of Object.getOwnPropertyNames(input)) result[key] = own(input as object, key);
	return result;
}
function list(input: unknown, max: number): unknown[] {
	check(
		!types.isProxy(input) &&
			Array.isArray(input) &&
			Object.getPrototypeOf(input) === Array.prototype &&
			input.length <= max &&
			Reflect.ownKeys(input).length === input.length + 1,
	);
	return Array.from({ length: input.length }, (_, i) => own(input, String(i)));
}

function references(options: CapturedOptions) {
	const registry = new Map<string, ReadonlyMap<string, ObservableColumn>>();
	for (const table of [options.source, ...options.dimensions]) {
		registry.set(
			table === options.source ? "root" : table.name,
			new Map(table.observable.map((col) => [col.name, col])),
		);
	}
	const used = new Set<string>();
	function field(input: unknown): Field {
		check(typeof input === "string" && input.length <= 127);
		const [namespace, name, ...rest] = input.split(".");
		check(namespace && name && !rest.length);
		const observable = registry.get(namespace)?.get(name);
		check(observable);
		if (namespace !== "root") used.add(namespace);
		check(used.size <= 4);
		return Object.freeze({ kind: "field", name: input, namespace, observable });
	}
	function joins(): readonly Dimension[] {
		return Object.freeze(
			options.dimensions.filter((d) => used.has(d.name)).sort((a, b) => (a.name < b.name ? -1 : 1)),
		);
	}
	return { field, joins };
}

function projection<E extends Expression>(input: unknown, resolve: (value: unknown) => E) {
	record(input);
	const keys = Reflect.ownKeys(input);
	check(keys.length >= 1 && keys.length <= 16);
	const entries = keys.map((alias) => {
		logical(alias);
		return Object.freeze({ alias, expression: resolve(own(input, alias)) });
	});
	return Object.freeze(entries.sort((a, b) => (a.alias < b.alias ? -1 : 1)));
}

function term(input: unknown, field: (value: unknown) => Field, major: number) {
	const data = slots(input, "column", "op", "equals", "value");
	const ref = field(data.column);
	const codec = ref.observable.column.codec;
	if ("equals" in data) {
		check(!("op" in data) && !("value" in data));
		const value = data.equals;
		check(value === null || validLiteral(codec, value, major));
		return Object.freeze({
			field: ref,
			op: value === null ? ("isNull" as const) : ("eq" as const),
			value: value as Scalar,
		});
	}
	const { op, value } = data;
	if (op === "isNull" || op === "isNotNull") {
		check(!("value" in data));
		return Object.freeze({ field: ref, op, value: null });
	}
	if (op === "prefix" || op === "substring") {
		check(codec === "text" && validText(value, 512));
		const escaped = value.replace(/[!%_]/g, "!$&");
		return Object.freeze({
			field: ref,
			op,
			value,
			pattern: `${op === "substring" ? "%" : ""}${escaped}%`,
		});
	}
	check(
		(op === "gt" || op === "gte" || op === "lt" || op === "lte") &&
			codec !== "boolean" &&
			typeof value === "string" &&
			validLiteral(codec, value, major),
	);
	return Object.freeze({ field: ref, op, value });
}

function unique(names: readonly string[]) {
	const seen = new Set(names);
	check(names.length === seen.size);
	return seen;
}

function databaseShape(
	op: "select" | "aggregate",
	input: unknown,
	field: (value: unknown) => Field,
	major: number,
) {
	const data = slots(
		input,
		"project",
		"where",
		"order",
		"search",
		"limit",
		op === "aggregate" ? "group" : "after",
	);
	const { limit = 100, after = null, where = [], order = [] } = data;
	check(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 100);
	check(typeof after === "string" || (after === null && !("after" in data)));
	const group = Object.freeze(op === "aggregate" ? list(data.group, 8).map(field) : []);
	const grouped = unique(group.map((f) => f.name));
	const terms = list(where, 16).map((item) => term(item, field, major));
	unique(terms.map((t) => `${t.field.name}:${t.op}`));
	terms.sort((a, b) =>
		a.field.name === b.field.name ? (a.op < b.op ? -1 : 1) : a.field.name < b.field.name ? -1 : 1,
	);
	let search: Readonly<{
		field: Field;
		config: NonNullable<ObservableColumn["searchConfig"]>;
		text: string;
	}> | null = null;
	if ("search" in data) {
		const { field: name, text } = slots(data.search, "field", "text");
		const ref = field(name);
		const config = ref.observable.searchConfig;
		check(config && validText(text, 256));
		search = Object.freeze({ field: ref, config, text });
	}
	function expression(value: unknown): Expression {
		check(typeof value === "string" && value.length <= 131);
		if (value === "rank") {
			check(op === "select" && search);
			return Object.freeze({ kind: value, name: value });
		}
		if (value === "count") {
			check(op === "aggregate");
			return Object.freeze({ kind: value, name: value });
		}
		const colon = value.indexOf(":");
		if (colon !== -1) {
			const kind = value.slice(0, colon);
			check(op === "aggregate" && (kind === "min" || kind === "max" || kind === "sum"));
			const ref = field(value.slice(colon + 1));
			check(ref.observable.aggregates?.includes(kind));
			return Object.freeze({ kind, name: value, field: ref });
		}
		check(op === "select" || grouped.has(value));
		return field(value);
	}
	const project = projection(data.project, expression);
	const orders: Order[] = list(order, 8).map((item) => {
		const { field: name, direction, nulls } = slots(item, "field", "direction", "nulls");
		check((direction === "asc" || direction === "desc") && (nulls === "first" || nulls === "last"));
		return Object.freeze({ expression: expression(name), direction, nulls });
	});
	const ordered = unique(orders.map((o) => o.expression.name));
	if (op === "select") {
		orders.push(
			Object.freeze({
				expression: Object.freeze({ kind: "key", name: "key" } as const),
				direction: "asc",
				nulls: "last",
			}),
		);
	} else {
		for (const ref of group)
			if (!ordered.has(ref.name))
				orders.push(Object.freeze({ expression: ref, direction: "asc", nulls: "last" }));
	}
	return {
		project,
		group,
		terms: Object.freeze(terms),
		search,
		orders: Object.freeze(orders),
		limit,
		after,
	};
}

function digest(value: unknown) {
	return createHash("sha256").update(canonicalValueJson(value)).digest("base64url");
}

// Keep the universe and joined filters separate. The latter must never
// participate in validation or class discovery.
export function captureSelect(
	options: CapturedOptions,
	major: number,
	operation: Operation,
	query: unknown,
	input: unknown,
) {
	try {
		const { source } = options;
		const { field, joins } = references(options);
		if (operation === "projectPage") {
			check(options.mode === "checked");
			const { context, request, sort } = capturePage(source, major, query as ListQuery);
			const project = projection(input, field);
			const dimensions = joins();
			const shapeDigest = digest([
				operation,
				project.map((p) => [p.alias, p.expression.name]),
				dimensions.map((d) => d.name),
				[sort.name, sort.parts, sort.cursorBytes ?? 2048],
				["key", "asc", "last"],
			]);
			return Object.freeze({
				operation,
				context: captureContext(context, source.tenant.codec as KeyCodec),
				request,
				cursorBytes: sort.cursorBytes ?? 2048,
				project,
				dimensions,
				shapeDigest,
			});
		}
		check(options.mode === "database" && (operation === "select" || operation === "aggregate"));
		const { context, request } = captureRequest(source, major, query as ListQuery, false);
		const shape = databaseShape(operation, input, field, major);
		const dimensions = joins();
		const { project, terms, search, orders, group } = shape;
		const shapeDigest = digest([
			operation,
			project.map((p) => [p.alias, p.expression.name]),
			dimensions.map((d) => d.name),
			terms.map((t) => [t.field.name, t.field.observable.column.codec, t.op, t.value]),
			search ? [search.field.name, search.config.schema, search.config.name, search.text] : null,
			orders.map((o) => [o.expression.name, o.direction, o.nulls]),
			group.map((f) => f.name),
		]);
		return Object.freeze({
			operation,
			context: captureContext(context, source.tenant.codec as KeyCodec),
			request,
			...shape,
			dimensions,
			shapeDigest,
		});
	} catch {
		throw new ListError("REQUEST_INVALID");
	}
}

export function selectScope(
	options: CapturedOptions,
	ast: ReturnType<typeof captureSelect>,
	resolved?: "domain" | "occurring",
) {
	const { source, authorityTables, dimensions, selectCursorBytes, tenantSetting, mode } = options;
	const { operation, context, request, shapeDigest } = ast;
	if (
		operation === "aggregate" ||
		(mode === "checked"
			? operation !== "projectPage" || resolved !== undefined
			: operation !== "select" ||
				(resolved !== "domain" && resolved !== "occurring") ||
				(options.strategy !== "auto" && options.strategy !== resolved))
	)
		throw new ListError("CURSOR_INVALID");
	return digest([
		1,
		operation,
		[
			source,
			authorityTables,
			dimensions,
			mode === "database" ? options.equalityFacts : [],
			tenantSetting,
			selectCursorBytes,
		],
		mode === "database" ? [mode, options.strategy, resolved] : mode,
		context.tenant,
		context.actor.type,
		context.actor.id,
		context.session,
		request.terms.map((t) => [t.name, t.op, t.value]),
		shapeDigest,
	]);
}
