import { classify, compareTuples, occurringPlan, type Plan } from "./axes.js";
import { validKey } from "./codecs.js";
import { predicatesFor } from "./filter.js";
import type { Snapshot } from "./lease.js";
import { observations, validity } from "./observations.js";
import { readRows } from "./read.js";
import { mappedRoot, projectRelationships } from "./relationship-sql.js";
import type { Request } from "./request.js";
import { mapRow, decide } from "./row.js";
import { root } from "./scan.js";
import { quote } from "./sql.js";
import { ListError, type KeyCodec, type Scalar } from "./types.js";
import { expression } from "./wire.js";

function invalid(): never {
	throw new ListError("RESOURCE_INVALID");
}

async function discover(snapshot: Snapshot, plan: Plan, terms: Request["terms"]) {
	const { client, context, source } = snapshot;
	const { prefix, scan, enumTypes } = root(snapshot, []);
	const values: Scalar[] = [context.tenant];
	const where = predicatesFor(source.tenant, terms, enumTypes, values, prefix).join(" AND ");
	const tuple = observations(plan, enumTypes, values, snapshot);
	const key = expression(prefix + quote(source.key.name), source.key.codec);
	const valid = validity(snapshot);
	const fields = tuple.map((_, i) => `t${i}`);
	const input = [`${key} AS k`, ...tuple.map((sql, i) => `${sql} AS t${i}`)];
	if (valid) input.push(`${valid} AS ok`);
	const u = `SELECT ${input.join(", ")} FROM ${mappedRoot(snapshot, scan, values, plan)} WHERE ${where}`;
	const distinct = fields.length ? `DISTINCT ON (${fields.join(", ")})` : "";
	const ordered = [...fields, "k"].join(", ");
	const witnesses = `SELECT ${distinct} ${ordered},true AS hit FROM u ${valid ? "WHERE ok" : ""} ORDER BY ${ordered} LIMIT ${fields.length ? 257 : 1}`;
	const output = [valid ? "proof.ok" : "true", "hit", "k", ...fields]
		.map((sql, i) => `${sql}::pg_catalog.text AS c${i}`)
		.join(", ");
	const text = valid
		? `WITH u AS MATERIALIZED (${u}), proof AS (SELECT coalesce(bool_and(ok IS TRUE),true) AS ok FROM u), witnesses AS (${witnesses}) SELECT ${output} FROM proof LEFT JOIN witnesses ON true`
		: `WITH u AS (${u}), witnesses AS (${witnesses}) SELECT ${output} FROM witnesses`;
	const rows = await readRows(client, { text, values }, fields.length + 3, "REQUEST_INVALID");
	if ((valid && !rows.length) || rows.some((row) => row[0] !== "true")) invalid();
	// The left join produces exactly one all-NULL witness on empty U.
	if (valid && rows.length === 1 && rows[0]?.slice(1).every((v) => v === null))
		return new Map<string, unknown[]>();
	if (rows.length > 256) throw new ListError("PLAN_UNSUPPORTED");
	const result = new Map<string, unknown[]>();
	for (const [_, hit, k, ...tags] of rows) {
		if (hit !== "true" || !validKey(source.key.codec as KeyCodec, k) || result.has(k)) invalid();
		result.set(k, tags);
	}
	return result;
}

// Discovery never sees the page frontier, order, grants or budget. Hydrate
// all selected keys together, on the same tenant-restricted snapshot.
export async function occurring(
	snapshot: Snapshot,
	request: Request,
	plan = occurringPlan(snapshot, new Set(snapshot.equalityFacts)),
) {
	const expected = await discover(snapshot, plan, request.terms);
	const classes = [];
	if (expected.size) {
		const { client, source, context } = snapshot;
		const { prefix, scan, columns, select, enumTypes } = root(snapshot, []);
		const values: Scalar[] = [context.tenant];
		projectRelationships(snapshot, select, values);
		const where = predicatesFor(source.tenant, [], enumTypes, values, prefix);
		const { codec, name } = source.key;
		const binds = [...expected.keys()].map((k) => expression(`$${values.push(k)}`, codec));
		where.push(`${expression(prefix + quote(name), codec)} IN (${binds.join(", ")})`);
		const text = `SELECT ${select.join(", ")} FROM ${mappedRoot(snapshot, scan, values)} WHERE ${where.join(" AND ")}`;
		const rows = await readRows(client, { text, values }, select.length, "TRANSACTION_FAILED");
		for (const row of rows) {
			const { resource } = mapRow(snapshot, columns, [], row);
			const tuple = classify(plan, resource);
			const tags = expected.get(resource.ref.id);
			if (!tags || tuple.some((v, i) => v !== tags[i])) invalid();
			expected.delete(resource.ref.id);
			classes.push({ tuple, decision: decide(snapshot, resource), key: resource.ref.id });
		}
		if (expected.size) invalid();
	}
	// Hydration has no ORDER BY. Never expose the backend's scan order.
	classes.sort((a, b) => compareTuples(a.tuple, b.tuple));
	return { plan, classes };
}
