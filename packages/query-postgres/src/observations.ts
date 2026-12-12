import type { Plan, Pair, MappedFact } from "./axes.js";
import type { Snapshot } from "./lease.js";
import { existence, scalarValue, rootPrefix } from "./relationship-sql.js";
import { rootEndpoints } from "./relationships.js";
import { quote } from "./sql.js";
import { ListError, type QueryColumn, type Scalar } from "./types.js";
import { expression, validLength as length, validText } from "./wire.js";

export function present(f: MappedFact, prefix = "") {
	if (f.lookup !== undefined) return `(f${f.lookup}.hit IS TRUE)`;
	return f.present === undefined ? "TRUE" : expression(prefix + quote(f.present), "boolean");
}

function combine(digits: string[]): string {
	if (digits.length === 1) return digits[0] as string;
	const half = Math.floor(digits.length / 2);
	return `(${combine(digits.slice(0, half))} || ${combine(digits.slice(half))})`;
}

export function renderer(
	enums: Readonly<Record<string, string>>,
	values: Scalar[],
	prefix = "",
	snapshot?: Snapshot,
) {
	const slots = new Map<string, string>();
	function bind(c: QueryColumn, name: string) {
		const key = `${c.codec}:${name}`;
		let slot = slots.get(key);
		if (!slot) {
			if (values.length >= 65535) throw new ListError("PLAN_UNSUPPORTED");
			slot = expression(`$${values.push(name)}`, c.codec);
			slots.set(key, slot);
		}
		return slot;
	}
	const column = (c: QueryColumn) => expression(prefix + quote(c.name), c.codec, enums[c.name]);
	function value(f: MappedFact) {
		if (f.lookup === undefined) return column(f.value);
		if (!snapshot) throw new ListError("PLAN_UNSUPPORTED");
		return scalarValue(snapshot, f.lookup);
	}
	function comparison([a, b]: Pair) {
		const x = value(a),
			y = value(b);
		const same = a.value.codec === b.value.codec;
		const eq = same ? `${x} = ${y}` : `${expression(x, "text")} = ${expression(y, "text")}`;
		const missing = `(NOT ${present(a, prefix)} OR NOT ${present(b, prefix)} OR ${x} IS NULL OR ${y} IS NULL)`;
		return { missing, eq };
	}
	return { bind, column, comparison, value };
}
export function observations(
	{ axes, pairs }: Plan,
	enums: Readonly<Record<string, string>>,
	values: Scalar[],
	snapshot?: Snapshot,
) {
	const prefix = snapshot ? rootPrefix(snapshot.source) : "";
	const { bind, column, comparison, value } = renderer(enums, values, prefix, snapshot);
	function digit(pair: Pair) {
		const { missing, eq } = comparison(pair);
		return `CASE WHEN ${missing} THEN '0' WHEN ${eq} THEN '1' ELSE '2' END`;
	}
	const tuple: string[] = [];
	for (const axis of axes) {
		if (axis.kind === "relationship") {
			if (!snapshot) throw new ListError("PLAN_UNSUPPORTED");
			tuple.push(existence(snapshot, axis.fact, values));
			continue;
		}
		const c = axis.kind === "scope" ? axis.column : axis.fact.value;
		const x = axis.kind === "scope" ? column(c) : value(axis.fact);
		const tests = axis.names
			.map((name, i) => `WHEN ${x} = ${bind(c, name)} THEN ${i + (axis.kind === "scope" ? 1 : 3)}`)
			.join(" ");
		if (axis.kind === "scope") {
			tuple.push(tests ? `CASE ${tests} ELSE 0 END` : "0");
			continue;
		}
		const p = present(axis.fact, prefix);
		tuple.push(`CASE WHEN NOT ${p} THEN 0 WHEN ${x} IS NULL THEN 1 ${tests} ELSE 2 END`);
		if (axis.kind === "exact") tuple.push(`CASE WHEN ${p} THEN ${x} END`);
	}
	if (pairs.length) tuple.push(expression(combine(pairs.map(digit)), "text"));
	return tuple;
}

export function validity(snapshot: Snapshot) {
	const { admission, source } = snapshot;
	const missing = admission.database?.dynamic;
	// An absent validity predicate means every mapped input is certified.
	if (
		!missing ||
		"jsonb" in source.ancestors ||
		source.facts.some((f) => f.value.codec === "jsonb")
	)
		throw new ListError("PLAN_UNSUPPORTED");
	const prefix = rootPrefix(source);
	const tests: string[] = [];
	for (const { name } of [
		source.key,
		...source.ancestors.map((a) => a.id),
		...rootEndpoints(source),
	]) {
		if (missing.includes(name)) tests.push(length(name, true, prefix));
	}
	for (const f of source.facts) {
		if (missing.includes(f.value.name))
			tests.push(`(NOT ${present(f, prefix)} OR ${length(f.value.name, false, prefix)})`);
	}
	for (const [i, edge] of (source.relationships ?? []).entries()) {
		if (admission.scalars[edge.fact]?.dynamic)
			tests.push(validText(scalarValue(snapshot, i), false));
	}
	return tests.join(" AND ") || undefined;
}
