import type { Plan } from "./axes.js";
import type { Snapshot } from "./lease.js";
import { present, renderer } from "./observations.js";
import { existence, rootPrefix } from "./relationship-sql.js";
import { ListError, type Scalar } from "./types.js";

export interface Partition {
	plan: Plan;
	classes: readonly { tuple: readonly (string | null)[]; decision: { allowed: boolean } }[];
}

// Invert observations, never policy leaves. Each conjunction describes a
// complete class including all scope matches and all joint observations.
export function inverse(
	{ plan, classes }: Partition,
	enums: Readonly<Record<string, string>>,
	values: Scalar[],
	snapshot?: Snapshot,
) {
	const prefix =
		(snapshot && rootPrefix(snapshot.source)) || plan.axes.some((a) => a.kind === "relationship")
			? "r."
			: "";
	const { column, bind, comparison, value: factValue } = renderer(enums, values, prefix, snapshot);
	const edges = new Map<string, string>();
	const required = new Map<string, string>();
	const allowed = classes.filter((c) => c.decision.allowed);
	const common = new Map<number, string>();
	const grants: string[] = [];
	for (const { tuple } of allowed) {
		let i = 0;
		const tests: string[] = [];
		for (const axis of plan.axes) {
			if (axis.kind === "relationship") {
				const tag = tuple[i++];
				if (!snapshot || (tag !== "true" && tag !== "false"))
					throw new ListError("RESOURCE_INVALID");
				const position = i - 1;
				const alias = `b${i}`;
				// An edge that every allowed class has factors out of the union. As a
				// plain conjunct, PostgreSQL can start from the relationship table.
				const factored = allowed.every((a) => a.tuple[position] === "true");
				const found = factored ? required : edges;
				if (!found.has(alias)) found.set(alias, existence(snapshot, axis.fact, values));
				if (!factored) tests.push(tag === "true" ? `rb.${alias}` : `NOT rb.${alias}`);
				continue;
			}
			const c = axis.kind === "scope" ? axis.column : axis.fact.value;
			const x = axis.kind === "scope" ? column(c) : factValue(axis.fact);
			const tag = tuple[i++];
			const payload = axis.kind === "exact" ? tuple[i++] : undefined;
			if (axis.kind !== "scope") {
				if (tag === "0") {
					tests.push(`NOT ${present(axis.fact, prefix)}`);
					continue;
				}
				if (axis.fact.lookup !== undefined || axis.fact.present !== undefined)
					tests.push(present(axis.fact, prefix));
				if (tag === "1") {
					tests.push(`${x} IS NULL`);
					continue;
				}
			}
			if ((axis.kind === "scope" && tag === "0") || (axis.kind === "compressed" && tag === "2")) {
				if (axis.kind === "compressed") tests.push(`${x} IS NOT NULL`);
				// A scope remainder can exclude hundreds of ids. Factor it out
				// only if it constrains every disjunct at this tuple position.
				const position = i - 1;
				if (!axis.names.length || common.has(position)) continue;
				const exclusion = `${x} NOT IN (${axis.names.map((v) => bind(c, v)).join(", ")})`;
				if (
					axis.kind === "scope" &&
					grants.length === 0 &&
					allowed.every((a) => a.tuple[position] === "0")
				)
					common.set(position, exclusion);
				else tests.push(exclusion);
				continue;
			}
			const value =
				axis.kind === "exact" ? payload : axis.names[Number(tag) - (axis.kind === "scope" ? 1 : 3)];
			if (value == null) throw new ListError("RESOURCE_INVALID");
			tests.push(`${x} = ${bind(c, value)}`);
		}
		for (const [j, pair] of plan.pairs.entries()) {
			const { missing, eq } = comparison(pair);
			const digit = tuple[i]?.[j];
			if (digit === "0") tests.push(missing);
			else if (digit === "1" || digit === "2")
				tests.push(`NOT ${missing} AND ${digit === "2" ? "NOT " : ""}(${eq})`);
			else throw new ListError("RESOURCE_INVALID");
		}
		grants.push(`(${tests.join(" AND ") || "TRUE"})`);
	}
	const union = `(${grants.join(" OR ") || "FALSE"})`;
	const result = common.size ? `(${[...common.values()].join(" AND ")} AND ${union})` : union;
	const conjuncts = [...required.values()];
	if (!edges.size) return [...conjuncts, result].join(" AND ");
	// Evaluate each correlated EXISTS once per root even for a 256-class
	// union. Keep the private columns out of the root and disclosure scopes.
	const fields = [...edges].map(([alias, sql]) => `${sql} AS ${alias}`);
	conjuncts.push(`(SELECT ${result} FROM (SELECT ${fields.join(", ")} OFFSET 0) AS rb)`);
	return conjuncts.join(" AND ");
}
