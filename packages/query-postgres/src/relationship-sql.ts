import type { PoolClient } from "pg";
import type { Admission } from "./admission.js";
import type { Plan } from "./axes.js";
import { validKey } from "./codecs.js";
import type { Snapshot } from "./lease.js";
import { readRows } from "./read.js";
import { endpoints } from "./relationships.js";
import { qualified, quote } from "./sql.js";
import {
	type KeyCodec,
	type QuerySource,
	type QueryColumn,
	type RelationshipFact,
	type Scalar,
	ListError,
	requireSource,
} from "./types.js";
import { expression, validLiteral, validLength } from "./wire.js";

function operand(admission: Admission, edge: RelationshipFact, column: QueryColumn, sql: string) {
	if (column.codec !== "enum") return expression(sql, column.codec);
	const type = admission.enumTypes[qualified(edge)]?.[column.name];
	if (!type) throw new ListError("SOURCE_CHANGED");
	return `(${sql}::${type})`;
}

// Let PostgreSQL validate native ranges, enum membership and equal values
// with different spellings. This runs under registration locks even on empty tables.
export async function validateOperands(
	client: PoolClient,
	source: QuerySource,
	admission: Admission,
	major: number,
) {
	const tests: string[] = [],
		values: Scalar[] = [];
	for (const edge of source.relationships ?? []) {
		for (const term of edge.terms ?? []) {
			const binds = term.values.map((v) => {
				requireSource(validLiteral(term.column.codec, v, major));
				return `(${operand(admission, edge, term.column, `$${values.push(v)}`)})`;
			});
			tests.push(
				`(SELECT count(DISTINCT v)=${binds.length} FROM (VALUES ${binds.join(",")}) AS operands(v))`,
			);
		}
	}
	if (!tests.length) return;
	const text = `SELECT (${tests.join(" AND ")})::pg_catalog.text AS c0`;
	const rows = await readRows(client, { text, values }, 1, "SOURCE_INVALID");
	requireSource(rows.length === 1 && rows[0]?.[0] === "true");
}

export async function relationshipAuthority({ client, context, source, admission }: Snapshot) {
	const markers = new Set<string>();
	const validity = new Set<string>();
	for (const edge of source.relationships ?? []) {
		for (const [column, value] of endpoints(edge)) {
			if (
				value.from === "actor" &&
				(value.type !== context.actor.type || !validKey(column.codec as KeyCodec, context.actor.id))
			)
				throw new ListError("AUTHORITY_INVALID");
		}
		const { coverage } = edge;
		const tenant = (c: QueryColumn) =>
			`${expression(quote(c.name), c.codec)} = ${expression("$1", c.codec)}`;
		if (coverage !== "authoritative-table") {
			const ready = expression(quote(coverage.ready), "boolean");
			const text = `(SELECT count(*) = 1 AND bool_and(${ready}) FROM ${admission.scans[qualified(coverage)]} WHERE ${tenant(coverage.tenant)})`;
			markers.add(text);
		}
		// This operation's own catalog read found these CHECKs. ACCESS SHARE is held from
		// before that read until commit, and dropping a CHECK needs ACCESS EXCLUSIVE.
		// It does not block ATTACH PARTITION, which can add rows that no check here covers.
		// Operations must be drained before any partition change.
		const proven = admission.provenIds[edge.fact];
		const checks = endpoints(edge)
			.filter(([c]) => c.codec === "text" && !proven?.includes(c.name))
			.map(([c]) => validLength(c.name, true));
		if (checks.length) {
			const text = `NOT EXISTS (SELECT 1 FROM ${admission.scans[qualified(edge)]} WHERE ${tenant(edge.tenant)} AND NOT (${checks.join(" AND ")}))`;
			validity.add(text);
		}
	}
	if (!markers.size && !validity.size) return;
	// Batch all distinct checks, but never let invalid endpoint data mask a
	// missing readiness marker. CASE guards the second set of subqueries.
	const ready = [...markers].join(" AND ") || "TRUE";
	const valid = [...validity].join(" AND ") || "TRUE";
	const text = `SELECT CASE WHEN (${ready}) IS NOT TRUE THEN 'unready'
 WHEN (${valid}) IS NOT TRUE THEN 'invalid' ELSE 'ok' END::pg_catalog.text AS c0`;
	const rows = await readRows(client, { text, values: [context.tenant] }, 1, "TRANSACTION_FAILED");
	if (rows.length !== 1) throw new ListError("TRANSACTION_FAILED");
	const result = rows[0]?.[0];
	if (result === "unready") throw new ListError("AUTHORITY_INVALID");
	if (result === "invalid") throw new ListError("RESOURCE_INVALID");
	if (result !== "ok") throw new ListError("TRANSACTION_FAILED");
}

// The frozen declaration is the predicate tree. Every data path uses this
// renderer, with the same outer root alias and statement-local bind vector.
function predicate(
	{ source, context, admission }: Snapshot,
	edge: RelationshipFact,
	values: Scalar[],
) {
	const alias = `e${source.relationships?.indexOf(edge)}`;
	const field = (c: QueryColumn) => operand(admission, edge, c, `${alias}.${quote(c.name)}`);
	const root = (c: QueryColumn) => expression(`r.${quote(c.name)}`, c.codec);
	const tests = [`${field(edge.tenant)} = ${root(source.tenant)}`];
	for (const [column, value] of endpoints(edge)) {
		const rhs =
			value.from === "actor"
				? expression(`$${values.push(context.actor.id)}`, column.codec)
				: root(value.from === "key" ? source.key : value.column);
		tests.push(`${field(column)} = ${rhs}`);
	}
	for (const term of edge.terms ?? []) {
		const binds = term.values.map((v) =>
			operand(admission, edge, term.column, `$${values.push(v)}`),
		);
		tests.push(
			`${field(term.column)} ${binds.length === 1 ? `= ${binds[0]}` : `IN (${binds.join(", ")})`}`,
		);
	}
	for (const [time, op] of [
		[edge.starts, "<="],
		[edge.expires, ">"],
	] as const) {
		if (!time) continue;
		const sql = field(time.column);
		const test = `${sql} ${op} pg_catalog.transaction_timestamp()`;
		tests.push(time.nullIsOpen ? `(${sql} IS NULL OR ${test})` : test);
	}
	return {
		field,
		from: `FROM ${admission.scans[qualified(edge)]} AS ${alias} WHERE ${tests.join(" AND ")}`,
	};
}

export function existence(snapshot: Snapshot, edge: RelationshipFact, values: Scalar[]) {
	return `EXISTS (SELECT 1 ${predicate(snapshot, edge, values).from})`;
}

// A physical root can itself have columns named hit and v.
export function rootPrefix(source: QuerySource) {
	return source.relationships?.some((e) => e.scalar) ? "r." : "";
}

// Only the pinned, pre-filter unique lookups become joins. Presence is
// independent of the value, including for a nullable boolean.
export function mappedRoot(snapshot: Snapshot, scan: string, values: Scalar[], plan?: Plan) {
	let from = `${scan} AS r`;
	for (const [i, edge] of (snapshot.source.relationships ?? []).entries()) {
		if (!edge.scalar) continue;
		// Point, checked and witness reads omit the plan and hydrate every fact.
		// Both operands of a pair have axes. Unobserved values still need a
		// lookup unless the admission proof covers their validity.
		if (
			plan &&
			snapshot.admission.scalars[edge.fact]?.dynamic === false &&
			!plan.axes.some(
				(axis) => (axis.kind === "exact" || axis.kind === "compressed") && axis.fact.lookup === i,
			)
		)
			continue;
		const lookup = predicate(snapshot, edge, values);
		from += ` LEFT JOIN LATERAL (SELECT true AS hit, ${lookup.field(edge.scalar.column)} AS v ${lookup.from}) AS f${i} ON true`;
	}
	return from;
}

export function scalarValue(snapshot: Snapshot, i: number) {
	const edge = snapshot.source.relationships?.[i];
	if (!edge?.scalar) throw new ListError("SOURCE_CHANGED");
	const c = edge.scalar.column;
	const type = snapshot.admission.enumTypes[qualified(edge)]?.[c.name];
	if (c.codec === "enum" && !type) throw new ListError("SOURCE_CHANGED");
	return expression(`f${i}.v`, c.codec, type);
}

export function projectRelationships(snapshot: Snapshot, select: string[], values: Scalar[]) {
	for (const [i, edge] of (snapshot.source.relationships ?? []).entries()) {
		if (edge.scalar) {
			select.push(`(f${i}.hit IS TRUE)::pg_catalog.text AS "c${select.length}"`);
			select.push(`${scalarValue(snapshot, i)}::pg_catalog.text AS "c${select.length}"`);
			continue;
		}
		select.push(`(${existence(snapshot, edge, values)})::pg_catalog.text AS "c${select.length}"`);
	}
}
