import { types } from "node:util";
import { fields, own } from "./descriptor.js";
import { quote } from "./sql.js";
import { ListError, type QueryColumn, type Scalar } from "./types.js";
import { expression, validLiteral } from "./wire.js";

export const operators = new Map([
	["gt", ">"],
	["gte", ">="],
	["lt", "<"],
	["lte", "<="],
]);

export function captureTerms(
	where: unknown,
	columns: ReadonlyMap<string, QueryColumn>,
	major: number,
	authority = false,
) {
	function invalid(): never {
		throw new ListError(authority ? "AUTHORITY_INVALID" : "REQUEST_INVALID");
	}
	if (
		types.isProxy(where) ||
		!Array.isArray(where) ||
		Object.getPrototypeOf(where) !== Array.prototype ||
		where.length > 16 ||
		Reflect.ownKeys(where).length !== where.length + 1
	)
		invalid();
	const terms = [];
	const seen = new Set<string>();
	for (let i = 0; i < where.length; i++) {
		const term = own(where, String(i)) as object;
		fields(term, "column", "op", "equals", "value", "at", "orNull");
		const name = own(term, "column");
		if (typeof name !== "string") invalid();
		const column = columns.get(name);
		const codec = column?.codec;
		if (!column || !codec || codec === "jsonb") invalid();
		const equal = Object.hasOwn(term, "equals");
		const op = equal ? "eq" : own(term, "op");
		if (typeof op !== "string" || (!equal && (!operators.has(op) || codec === "boolean")))
			invalid();
		const key = JSON.stringify([name, op]);
		if (seen.has(key)) invalid();
		seen.add(key);
		const at = Object.hasOwn(term, "at");
		let value: Scalar = null,
			orNull = false;
		if (equal) {
			fields(term, "column", "equals");
			value = own(term, "equals") as Scalar;
		} else if (at) {
			fields(term, "column", "op", "at", "orNull");
			if (!authority || codec !== "timestamptz" || own(term, "at") !== "instant") invalid();
			orNull = Object.hasOwn(term, "orNull");
			if (orNull && own(term, "orNull") !== true) invalid();
		} else {
			fields(term, "column", "op", "value");
			value = own(term, "value") as Scalar;
		}
		if (!at && !(equal && value === null) && !validLiteral(codec, value, major)) invalid();
		terms.push(Object.freeze({ name, column, op, value, at, orNull }));
	}
	terms.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.op < b.op ? -1 : 1));

	return Object.freeze(terms);
}

export function predicatesFor(
	tenant: QueryColumn,
	terms: ReturnType<typeof captureTerms>,
	enumTypes: Readonly<Record<string, string>>,
	values: Scalar[],
	prefix = "",
) {
	const predicates = [
		`${expression(prefix + quote(tenant.name), tenant.codec)} = ${expression("$1", tenant.codec)}`,
	];
	for (const {
		column: { name, codec },
		op,
		value,
		at,
		orNull,
	} of terms) {
		const left = expression(prefix + quote(name), codec, enumTypes[name]);
		if (!at && value === null) {
			predicates.push(`${left} IS NULL`);
			continue;
		}
		const right = at
			? "pg_catalog.transaction_timestamp()"
			: expression(`$${values.push(value)}`, codec);
		const test = `${left} ${op === "eq" ? "=" : operators.get(op)} ${right}`;
		predicates.push(orNull ? `(${test} OR ${left} IS NULL)` : test);
	}

	return predicates;
}
