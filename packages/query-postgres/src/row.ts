import { trustedResource, type TrustedResource, type ResourceRef } from "@rolebook/core";
import { keyValue } from "./codecs.js";
import { type CapturedInt4Fact, decodeInt4Number } from "./int4-proof.js";
import type { Snapshot } from "./lease.js";
import { rootEndpoints } from "./relationships.js";
import type { Component } from "./request.js";
import {
	ListError,
	type KeyCodec,
	type QueryColumn,
	type QuerySource,
	type Scalar,
} from "./types.js";
import { decodeScalar } from "./wire.js";

// The same column may supply multiple refs, presence flags and sort values.
// Fetch it once. Observable-only columns outside the order stay out of Core.
export function pointColumns(
	source: QuerySource,
	parts: readonly Component[],
	int4Fact?: CapturedInt4Fact,
) {
	const columns: QueryColumn[] = [source.key];
	if ("jsonb" in source.ancestors) columns.push({ name: source.ancestors.jsonb, codec: "jsonb" });
	else for (const ancestor of source.ancestors) columns.push(ancestor.id);
	for (const fact of source.facts) {
		columns.push(fact.value);
		if (fact.present !== undefined) columns.push({ name: fact.present, codec: "boolean" });
	}
	if (int4Fact) columns.push(int4Fact.value);
	columns.push(...rootEndpoints(source));
	for (const part of parts) columns.push(part.column);
	return [...new Map(columns.map((c) => [c.name, c])).values()];
}

export function mapRow(
	snapshot: Snapshot,
	columns: readonly QueryColumn[],
	parts: readonly Component[],
	row: unknown[],
) {
	const { source, major, int4Fact, admission } = snapshot;
	const data: Record<string, unknown> = Object.create(null);
	for (const [i, column] of columns.entries())
		data[column.name] = decodeScalar(column.codec, row[i], major);
	const identity = (column: QueryColumn) =>
		keyValue(column.codec as KeyCodec, data[column.name], "RESOURCE_INVALID");
	const key = identity(source.key);
	for (const column of rootEndpoints(source)) identity(column);
	const values = Object.freeze(parts.map(({ column }) => data[column.name] as Scalar));
	const ancestors =
		"jsonb" in source.ancestors
			? (data[source.ancestors.jsonb] as readonly ResourceRef[])
			: source.ancestors.map(({ type, id }) => ({ type, id: identity(id) }));
	const attributes: Record<string, unknown> = Object.create(null);
	for (const f of source.facts) {
		if (f.present !== undefined) {
			const flag = data[f.present];
			if (flag === false) continue;
			if (flag !== true) throw new ListError("RESOURCE_INVALID");
		}
		attributes[f.fact] = data[f.value.name];
	}
	if (int4Fact) {
		// The stored wire stays canonical text. Only Core sees the number.
		const value = decodeInt4Number(data[int4Fact.value.name], major);
		if (!admission.int4Domain?.valueSet.has(value)) throw new ListError("RESOURCE_INVALID");
		attributes[int4Fact.fact] = value;
	}
	let offset = columns.length;
	for (const edge of source.relationships ?? []) {
		const hit = decodeScalar("boolean", row[offset++], major);
		if (typeof hit !== "boolean") throw new ListError("RESOURCE_INVALID");
		if (!edge.scalar) attributes[edge.fact] = hit;
		else {
			const value = decodeScalar(edge.scalar.column.codec, row[offset++], major);
			if (hit && value === null && admission.scalars[edge.fact]?.nonNull)
				throw new ListError("RESOURCE_INVALID");
			if (hit) attributes[edge.fact] = value;
			else if (value !== null) throw new ListError("RESOURCE_INVALID");
		}
	}
	try {
		const resource = trustedResource({ type: source.type, id: key }, ancestors, attributes);
		return { resource, frontier: Object.freeze({ key, values }) };
	} catch {
		throw new ListError("RESOURCE_INVALID");
	}
}
export function decide({ bound, source }: Snapshot, resource: TrustedResource) {
	try {
		const decision = bound.check({ permission: source.permission, resource });
		if (
			decision.code === "ALLOWED" ||
			decision.code === "EXPLICIT_DENY" ||
			decision.code === "NOT_GRANTED"
		)
			return decision;
	} catch {
		// Core rejects malformed snapshots at construction or at check time.
	}
	throw new ListError("RESOURCE_INVALID");
}

export function checkRow(
	snapshot: Snapshot,
	columns: readonly QueryColumn[],
	parts: readonly Component[],
	row: unknown[],
) {
	const { resource, frontier } = mapRow(snapshot, columns, parts, row);
	return { frontier, decision: decide(snapshot, resource) };
}
