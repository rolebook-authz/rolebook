import type { BindInput, PolicyCondition, RolebookPolicy, TrustedResource } from "@rolebook/core";
import { analyzeListRelevance } from "@rolebook/core/query-analysis";
import { validKey } from "./codecs.js";
import { type CapturedInt4Fact, isSignedInt4Literal } from "./int4-proof.js";
import type { Snapshot } from "./lease.js";
import {
	ListError,
	type FactColumn,
	type RelationshipFact,
	type KeyCodec,
	type QueryColumn,
} from "./types.js";
import { validLiteral } from "./wire.js";

export interface MappedFact extends FactColumn {
	readonly lookup?: number;
}
type ScopeAxis = { kind: "scope"; depth: number; column: QueryColumn; names: string[] };
type FactAxis = { kind: "exact" | "compressed"; fact: MappedFact; names: string[] };
export type Axis =
	| ScopeAxis
	| FactAxis
	| { kind: "relationship"; names: []; fact: RelationshipFact };
export type Pair = readonly [MappedFact, MappedFact];
export interface Plan {
	axes: Axis[];
	pairs: Pair[];
}
type Operand = { fact: MappedFact; value?: never } | { value: unknown; fact?: never };

function unsupported(): never {
	throw new ListError("PLAN_UNSUPPORTED");
}

function fixed(root: unknown, segments: string[]) {
	let value = root;
	for (const key of segments) {
		if (
			value === null ||
			typeof value !== "object" ||
			Array.isArray(value) ||
			!Object.hasOwn(value, key)
		)
			return;
		value = (value as Record<string, unknown>)[key];
	}
	return value;
}

const ordered: ReadonlySet<string> = new Set([
	"lessThan",
	"lessThanOrEqual",
	"greaterThan",
	"greaterThanOrEqual",
]);

// Check every rule, relevant to this binding or not. The number is only ever
// ordered against a policy literal, so no other read can depend on its type.
export function checkInt4PolicyOperands(policy: RolebookPolicy, int4Fact: CapturedInt4Fact) {
	const path = `resource.${int4Fact.fact}`;
	const refers = (fact: string) => fact === path || fact.startsWith(`${path}.`);
	function visit(node: PolicyCondition): void {
		if ("not" in node) return visit(node.not);
		if (!("operator" in node)) {
			for (const child of "any" in node ? node.any : "all" in node ? node.all : node.none)
				visit(child);
			return;
		}
		const { fact, operator, value } = node;
		if (refers(fact) && !(fact === path && ordered.has(operator) && isSignedInt4Literal(value)))
			unsupported();
		if (
			value &&
			typeof value === "object" &&
			"fact" in value &&
			typeof value.fact === "string" &&
			refers(value.fact)
		)
			unsupported();
	}
	for (const role of Object.values(policy.roles))
		for (const { where } of role.rules) if (where) visit(where);
}

function dependencies(
	binding: BindInput,
	type: string,
	facts: readonly MappedFact[],
	relationships: readonly RelationshipFact[],
	compressed: ReadonlySet<string>,
	conditions: readonly PolicyCondition[],
	int4Fact: CapturedInt4Fact | undefined,
) {
	const subject = {
		...binding.subject.attributes,
		type: binding.subject.type,
		id: binding.subject.id,
	};
	const observed = new Map<string, MappedFact | RelationshipFact>();
	const exact = new Set<string>();
	const constants = new Map<string, Set<string>>();
	const pairs = new Map<string, Pair>();
	function read(path: string): Operand {
		const [base, ...segments] = path.split(".");
		if (base !== "resource")
			return { value: fixed(base === "subject" ? subject : binding.context, segments) };
		const [name] = segments;
		if (name === "id") unsupported();
		if (name === "type") return { value: segments.length === 1 ? type : undefined };
		const fact = facts.find((f) => f.fact === name);
		if (!fact) {
			const edge = relationships.find((e) => e.fact === name);
			if (edge) {
				if (segments.length !== 1) unsupported();
				observed.set(edge.fact, edge);
			}
			// Boolean values can never equal a compressed string identity. Their
			// own exact axis captures both outcomes, including right-hand reads.
			return { value: undefined };
		}
		if (segments.length !== 1) unsupported();
		observed.set(fact.fact, fact);
		if (!compressed.has(fact.fact)) exact.add(fact.fact);
		return { fact };
	}
	function collect(fact: MappedFact, value: unknown) {
		if (typeof value !== "string" || !compressed.has(fact.fact)) return;
		let set = constants.get(fact.fact);
		if (!set) constants.set(fact.fact, (set = new Set()));
		set.add(value);
	}
	function visit(node: PolicyCondition): void {
		if ("not" in node) return visit(node.not);
		if (!("operator" in node)) {
			for (const child of "any" in node ? node.any : "all" in node ? node.all : node.none)
				visit(child);
			return;
		}
		const left = read(node.fact);
		const { operator, value } = node;
		if (operator === "exists") return;
		const right: Operand =
			value && typeof value === "object" && "fact" in value && typeof value.fact === "string"
				? read(value.fact)
				: { value };
		if (operator === "equals" || operator === "notEquals") {
			if (left.fact && right.fact) {
				const a = left.fact,
					b = right.fact;
				if (compressed.has(a.fact) && compressed.has(b.fact)) {
					const pair: Pair = a.fact < b.fact ? [a, b] : [b, a];
					pairs.set(`${pair[0].fact}:${pair[1].fact}`, pair);
					return;
				}
			} else {
				if (left.fact) collect(left.fact, right.value);
				if (right.fact) collect(right.fact, left.value);
				return;
			}
		} else if (operator === "oneOf" || operator === "noneOf") {
			if (!right.fact) {
				if (left.fact && Array.isArray(right.value))
					for (const item of right.value) collect(left.fact, item);
				return;
			}
		} else if (
			!int4Fact ||
			left.fact?.fact !== int4Fact.fact ||
			!ordered.has(operator) ||
			!isSignedInt4Literal(value)
		)
			unsupported();
		if (left.fact) exact.add(left.fact.fact);
		if (right.fact) exact.add(right.fact.fact);
	}
	conditions.forEach(visit);
	return {
		observed,
		exact,
		constants,
		pairs: [...pairs.values()].sort(([a, b], [c, d]) =>
			a.fact === c.fact ? (b.fact < d.fact ? -1 : 1) : a.fact < c.fact ? -1 : 1,
		),
	};
}

export function occurringPlan(
	{ analysisInput, source, admission, major, int4Fact }: Snapshot,
	compressed: ReadonlySet<string>,
): Plan {
	const proof = admission.database;
	if (
		!analysisInput ||
		!proof ||
		"jsonb" in source.ancestors ||
		source.facts.some((f) => f.value.codec === "jsonb")
	)
		unsupported();
	const { policy, binding } = analysisInput;
	if (int4Fact) checkInt4PolicyOperands(policy, int4Fact);
	const chain = [{ type: source.type, id: source.key }, ...source.ancestors];
	if (
		new Set(chain.map((c) => c.type)).size !== chain.length ||
		chain.some((c) => policy.resources[c.type]?.recursive)
	)
		unsupported();
	const relevance = analyzeListRelevance(policy, binding, source.permission);
	if (!relevance.valid) throw new ListError("AUTHORITY_INVALID");
	const { observed, exact, constants, pairs } = dependencies(
		binding,
		source.type,
		[
			...(int4Fact ? [{ fact: int4Fact.fact, value: int4Fact.value }] : []),
			...source.facts,
			...(source.relationships ?? []).flatMap((edge, lookup) =>
				edge.scalar ? [{ fact: edge.fact, value: edge.scalar.column, lookup }] : [],
			),
		],
		source.relationships ?? [],
		compressed,
		relevance.conditions,
		int4Fact,
	);
	const axes: Axis[] = [];
	for (const [depth, { type, id }] of chain.entries()) {
		const scopes = relevance.scopes.filter((s) => s.type === type);
		if (scopes.length)
			axes.push({
				kind: "scope",
				depth,
				column: id,
				names: scopes.map((s) => s.id).filter((k) => validKey(id.codec as KeyCodec, k)),
			});
	}
	for (const name of [...observed.keys()].sort()) {
		const fact = observed.get(name);
		if (!fact) unsupported();
		if ("left" in fact) {
			axes.push({ kind: "relationship", names: [], fact });
			continue;
		}
		const finite =
			fact.lookup === undefined ? proof.domains[fact.value.name] : admission.scalars[name]?.domain;
		const names = exact.has(name)
			? []
			: [...(constants.get(name) ?? [])]
					.filter(
						(v) => validLiteral(fact.value.codec, v, major) && (!finite || finite.includes(v)),
					)
					.sort();
		axes.push({ kind: exact.has(name) ? "exact" : "compressed", fact, names });
	}
	return { axes, pairs };
}

// Structural tuple on the lossless text wire. No truth values from policy
// evaluation are used in classification.
export function classify({ axes, pairs }: Plan, resource: TrustedResource) {
	const tuple: (string | null)[] = [];
	const get = (f: FactColumn) =>
		Object.hasOwn(resource.attributes, f.fact) ? resource.attributes[f.fact] : undefined;
	for (const axis of axes) {
		if (axis.kind === "scope") {
			const ref = axis.depth === 0 ? resource.ref : resource.ancestors[axis.depth - 1];
			if (!ref) throw new ListError("RESOURCE_INVALID");
			tuple.push(String(axis.names.indexOf(ref.id) + 1));
			continue;
		}
		if (axis.kind === "relationship") {
			const value = resource.attributes[axis.fact.fact];
			if (typeof value !== "boolean") throw new ListError("RESOURCE_INVALID");
			tuple.push(String(value));
			continue;
		}
		const value = get(axis.fact);
		const tag = value === undefined ? 0 : value === null ? 1 : 2;
		if (axis.kind === "exact") tuple.push(String(tag), tag === 2 ? String(value) : null);
		else tuple.push(String(tag === 2 ? axis.names.indexOf(value as string) + 3 : tag));
	}
	if (pairs.length)
		tuple.push(
			pairs
				.map(([a, b]) => {
					const x = get(a),
						y = get(b);
					return x == null || y == null ? "0" : x === y ? "1" : "2";
				})
				.join(""),
		);
	return tuple;
}

// Canonical order for tuples of the same plan, independent of SQL collation
// and native key order. Compare wire components by UTF-16 code unit, null first.
export function compareTuples(a: readonly (string | null)[], b: readonly (string | null)[]) {
	for (const [i, left] of a.entries()) {
		const right = b[i];
		if (left === right) continue;
		return left === null || (right != null && left < right) ? -1 : 1;
	}
	return 0;
}
