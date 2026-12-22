import { trustedResource } from "@rolebook/core";
import { classify, compareTuples, occurringPlan, type Axis, type Plan } from "./axes.js";
import type { Snapshot } from "./lease.js";
import { decide } from "./row.js";
import { ListError, type DatabaseOptions, type QueryColumn, type Scalar } from "./types.js";

function fresh(column: QueryColumn, names: readonly string[]) {
	const excluded = new Set(names);
	// The assignment and policy limits are far smaller than the positive int4 range.
	for (let i = 0; ; i++) {
		const value =
			column.codec === "uuid"
				? `00000000-0000-0000-0000-${i.toString(16).padStart(12, "0")}`
				: String(i);
		if (!excluded.has(value)) return value;
	}
}

type Bucket = Scalar | number | undefined;
function buckets(axis: Axis, { admission, int4Fact }: Snapshot): Bucket[] | undefined {
	if (axis.kind === "scope") {
		if (axis.names.length >= 256) return;
		return [fresh(axis.column, axis.names), ...axis.names];
	}
	if (axis.kind === "relationship") return [false, true];
	const { value, present } = axis.fact;
	if (axis.fact.fact === int4Fact?.fact) {
		const proof = admission.int4Domain;
		const required = present === undefined && axis.fact.lookup === undefined;
		if (!proof || !required || !admission.nonNull.includes(value.name))
			throw new ListError("PLAN_UNSUPPORTED");
		return [...proof.values];
	}
	const result: Bucket[] = [];
	const lookup = admission.scalars[axis.fact.fact];
	if (lookup || present !== undefined) result.push(undefined);
	if (!(lookup ? lookup.nonNull : admission.nonNull.includes(value.name))) result.push(null);
	const finite = lookup ? lookup.domain : admission.database?.domains[value.name];
	if (axis.kind === "compressed") {
		if (axis.names.length > 256) return;
		const named = new Set(axis.names);
		const other = finite
			? finite.find((v) => v.length <= 512 && !named.has(v))
			: fresh(value, axis.names);
		if (other !== undefined) result.push(other);
		return result.concat(axis.names);
	}
	if (value.codec === "boolean") return [...result, false, true];
	if (!finite) return;
	for (const label of finite) {
		if (label.length <= 512) result.push(label);
		if (result.length > 256) return;
	}
	return result;
}

function domain(snapshot: Snapshot, observations: Plan) {
	if (!snapshot.certified) return;
	// Independent OTHER values cannot represent joint coincidence. Replace
	// both participants with exact domains, or leave this to real witnesses.
	const exact = new Set(observations.pairs.flat());
	const axes = observations.axes.map((axis) =>
		axis.kind !== "scope" && axis.kind !== "relationship" && exact.has(axis.fact)
			? { kind: "exact" as const, fact: axis.fact, names: [] }
			: axis,
	);
	const dimensions: Bucket[][] = [];
	let product = 1;
	for (const axis of axes) {
		const values = buckets(axis, snapshot);
		if (!values) return;
		product = Math.min(257, product * values.length);
		if (product > 256) return;
		dimensions.push(values);
	}
	return { strategy: "domain" as const, plan: { axes, pairs: [] }, dimensions, product };
}

export function resolvePlan(snapshot: Snapshot, requested: DatabaseOptions["strategy"]) {
	if (snapshot.int4Fact && requested !== "domain") throw new ListError("PLAN_UNSUPPORTED");
	const plan = occurringPlan(snapshot, new Set(snapshot.equalityFacts));
	if (requested !== "occurring") {
		const finite = domain(snapshot, plan);
		if (finite) return finite;
		if (requested === "domain") throw new ListError("PLAN_UNSUPPORTED");
	}
	return { strategy: "occurring" as const, plan };
}

export function enumerate(
	snapshot: Snapshot,
	{ plan, dimensions, product }: NonNullable<ReturnType<typeof domain>>,
) {
	const { source } = snapshot;
	if ("jsonb" in source.ancestors) throw new ListError("PLAN_UNSUPPORTED");
	const chain = [{ type: source.type, id: source.key }, ...source.ancestors];
	const classes = [];
	for (let index = 0; index < product; index++) {
		const refs = chain.map(({ type, id }) => ({ type, id: fresh(id, []) }));
		const attributes: Record<string, Scalar | number> = Object.create(null);
		let remaining = index;
		for (const [i, values] of dimensions.entries()) {
			const axis = plan.axes[i] as Axis;
			const value = values[remaining % values.length];
			remaining = Math.floor(remaining / values.length);
			if (axis.kind === "scope") {
				const ref = refs[axis.depth];
				if (!ref || typeof value !== "string") throw new ListError("RESOURCE_INVALID");
				ref.id = value;
			} else if (value !== undefined) attributes[axis.fact.fact] = value;
		}
		try {
			const [ref, ...ancestors] = refs;
			if (!ref) throw new ListError("RESOURCE_INVALID");
			const resource = trustedResource(ref, ancestors, attributes);
			classes.push({ tuple: classify(plan, resource), decision: decide(snapshot, resource) });
		} catch {
			throw new ListError("RESOURCE_INVALID");
		}
	}
	classes.sort((a, b) => compareTuples(a.tuple, b.tuple));
	return { plan, classes };
}
