import { coreName, fields, pointName } from "./shape.js";
import {
	type QuerySource,
	type QueryColumn,
	type EdgeEndpoint,
	type RelationshipFact,
	requireSource as check,
} from "./types.js";
import { validLiteral } from "./wire.js";

export function relationshipTables(source: QuerySource) {
	const edges = source.relationships ?? [];
	return [
		...edges,
		...edges.flatMap((e) => (e.coverage === "authoritative-table" ? [] : [e.coverage])),
	];
}

export function endpoints(edge: RelationshipFact) {
	const pairs: [QueryColumn, EdgeEndpoint][] = [[edge.left, edge.leftValue]];
	if (edge.right !== undefined && edge.rightValue !== undefined)
		pairs.push([edge.right, edge.rightValue]);
	return pairs;
}

export function rootEndpoints(source: QuerySource) {
	return (source.relationships ?? []).flatMap((edge) =>
		endpoints(edge).flatMap(([, v]) => (v.from === "column" ? [v.column] : [])),
	);
}

export function validateRelationships(source: QuerySource) {
	const edges = source.relationships ?? [];
	const names = new Set(source.facts.map((f) => f.fact));
	check(Array.isArray(edges) && edges.length <= 16 && names.size + edges.length <= 64);
	for (const edge of edges as readonly RelationshipFact[]) {
		fields(
			edge,
			"schema",
			"table",
			"tenant",
			"fact",
			"left",
			"leftValue",
			"right",
			"rightValue",
			"terms",
			"starts",
			"expires",
			"scalar",
			"coverage",
		);
		pointName(edge.fact);
		check(!names.has(edge.fact) && edge.fact !== "id" && edge.fact !== "type");
		names.add(edge.fact);
		check(
			edge.tenant.codec === source.tenant.codec &&
				(edge.right === undefined) === (edge.rightValue === undefined),
		);
		const columns = new Set([edge.tenant.name]);
		let actor: string | undefined;
		for (const [column, value] of endpoints(edge)) {
			check(!columns.has(column.name));
			columns.add(column.name);
			if (value.from === "actor") {
				fields(value, "from", "type");
				coreName(value.type);
				check(actor === undefined || actor === value.type);
				actor = value.type;
			} else {
				check(value.from === "key" || value.from === "column");
				fields(value, "from", ...(value.from === "column" ? ["column"] : []));
				check((value.from === "key" ? source.key : value.column).codec === column.codec);
			}
		}
		if (edge.scalar !== undefined) {
			fields(edge.scalar, "column", "as");
			check(edge.scalar.as === undefined || edge.scalar.as === "id");
		}
		const marker = edge.coverage;
		if (marker !== "authoritative-table") {
			fields(marker, "schema", "table", "tenant", "ready");
			check(marker.tenant.codec === source.tenant.codec);
		}
		const terms = edge.terms ?? [];
		check(Array.isArray(terms) && terms.length <= 16);
		const seen = new Set<string>();
		for (const term of terms) {
			fields(term, "column", "values");
			const { column, values } = term;
			check(
				!seen.has(column.name) &&
					Array.isArray(values) &&
					values.length > 0 &&
					values.length <= 128 &&
					new Set(values).size === values.length,
			);
			seen.add(column.name);
			for (const v of values) check(validLiteral(column.codec, v, 18));
		}
		for (const time of [edge.starts, edge.expires]) {
			if (time === undefined) continue;
			fields(time, "column", "nullIsOpen");
			check(time.nullIsOpen === undefined || time.nullIsOpen === true);
		}
	}
}
