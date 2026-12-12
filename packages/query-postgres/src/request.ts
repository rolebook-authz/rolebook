import { keyValue } from "./codecs.js";
import { fields, own } from "./descriptor.js";
import { captureTerms } from "./filter.js";
import {
	ListError,
	type ListContext,
	type ListQuery,
	type QuerySource,
	type Scalar,
	type KeyCodec,
	type QueryColumn,
} from "./types.js";
import { scalar } from "./wire.js";

// The private boundary receives a decoded position. No token handling here.
export interface Frontier {
	readonly key: string;
	readonly values: readonly Scalar[];
}
export type { ListQuery } from "./types.js";
export interface PageQuery extends ListQuery {
	readonly size: number;
	readonly order?: string;
	readonly after?: Frontier | null;
}
export interface Component {
	readonly column: QueryColumn;
	readonly direction: "asc" | "desc";
	readonly nulls: "first" | "last";
}

function invalid(): never {
	throw new ListError("REQUEST_INVALID");
}

function frontier(
	input: unknown,
	source: QuerySource,
	parts: readonly Component[],
	major: number,
): Frontier | null {
	if (input === null) return null;
	fields(input, "key", "values");
	const key = keyValue(
		source.key.codec as KeyCodec,
		own(input as object, "key"),
		"REQUEST_INVALID",
	);
	const values = own(input as object, "values");
	if (
		!Array.isArray(values) ||
		Object.getPrototypeOf(values) !== Array.prototype ||
		values.length !== parts.length ||
		Reflect.ownKeys(values).length !== parts.length + 1
	)
		invalid();
	const copy = parts.map(({ column }, i) => {
		const value = own(values, String(i));
		if (value !== null && !scalar(column.codec, value, major, false)) invalid();
		return value as Scalar;
	});
	return Object.freeze({ key, values: Object.freeze(copy) });
}

function capture<T>(
	source: QuerySource,
	major: number,
	input: ListQuery,
	page: boolean,
	readAfter: (value: unknown, parts: readonly Component[]) => T,
) {
	try {
		fields(input, "context", "where", ...(page ? ["size", "order", "after"] : []));
		const context = own(input, "context") as ListContext;
		const columns = new Map(source.observable.map((o) => [o.name, o.column]));
		const terms = captureTerms(
			Object.hasOwn(input, "where") ? own(input, "where") : [],
			columns,
			major,
		);
		const size = page ? own(input, "size") : 1;
		if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 100) invalid();
		const order = Object.hasOwn(input, "order") ? own(input, "order") : "key_asc";
		const named = source.orders?.find((o) => o.name === order);
		const declared = order === "key_asc" ? [] : named?.parts;
		if (!declared) invalid();
		const parts = Object.freeze(
			declared.map(({ column, direction, nulls }) =>
				Object.freeze({ column: columns.get(column) ?? invalid(), direction, nulls }),
			),
		);
		const after = Object.hasOwn(input, "after") ? readAfter(own(input, "after"), parts) : null;
		const sort = named ?? ({ name: "key_asc", parts: [], cursorBytes: 1024 } as const);
		// registerSnapshot captures context synchronously before checkout.
		return { context, sort, request: Object.freeze({ terms, size, parts, after }) };
	} catch {
		invalid();
	}
}
export function captureRequest(
	source: QuerySource,
	major: number,
	input: ListQuery,
	page: boolean,
) {
	return capture(source, major, input, page, (value, parts) =>
		frontier(value, source, parts, major),
	);
}

export function capturePage(source: QuerySource, major: number, input: ListQuery) {
	return capture(source, major, input, true, (value) => {
		if (typeof value !== "string") invalid();
		return value;
	});
}
export type Request = ReturnType<typeof captureRequest>["request"];
