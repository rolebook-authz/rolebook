import { type FactReader, splitFact } from "../conditions.js";
import { fieldPattern, PolicyError } from "../input.js";
import { type CompiledPolicy, type CompiledRule, compilePolicy } from "../policy.js";
import type { TypedCompiledRule, TypedCondition } from "../runtime.js";
import {
	type Findings,
	type Path,
	pointer,
	type ResourceEntry,
	type Schema,
	type TypedDocument,
	type TypeTag,
} from "./capture.js";
import { declaredFact, declaredPermission, lineage } from "./program.js";

/**
 * One expression occurrence. `flags` says whether it may be absent (1) or null (2). `deps` are the
 * facts it reads, sorted. `cost` is its own charge and `errors` the refusals it can cause.
 */
type Site = readonly [
	op: "fact",
	type: TypeTag,
	flags: number,
	payload: string,
	children: readonly number[],
	deps: readonly string[],
	cost: number,
	errors: readonly string[],
];
type Rule = readonly [
	role: string,
	index: number,
	effect: "allow" | "deny",
	permission: string,
	fields: readonly string[] | null,
	root: number | null,
	output: null,
];

/** The compiled document, independent of the order its keys were written in. */
export interface Program {
	readonly format: "rolebook-ir";
	readonly version: 1;
	readonly env: {
		readonly resources: Readonly<Record<string, ResourceEntry>>;
		readonly roles: Readonly<
			Record<string, { readonly scope: string; readonly inherits: readonly string[] }>
		>;
		readonly schema: Schema;
	};
	/** By sorted role, then in source order. */
	readonly rules: readonly Rule[];
	/** By rule, then in preorder. */
	readonly sites: readonly Site[];
}

/** Where each rule and site is written and used, kept apart so that moving one changes no program. */
export interface Origins {
	readonly rules: readonly (readonly [source: string, use: string])[];
	readonly sites: readonly (readonly [site: number, source: string, use: string])[];
}

/**
 * Check the rules and number them and their conditions. The program is complete only when nothing
 * was found, here or earlier.
 */
export function emitProgram(
	{ resources, roles, schema, permissionSets }: TypedDocument,
	findings: Findings,
): { readonly program: Program; readonly origins: Origins } {
	const scopes: Record<string, Program["env"]["roles"][string]> = Object.create(null);
	const rules: Rule[] = [];
	const sites: Site[] = [];
	const origins = {
		rules: [] as Origins["rules"][number][],
		sites: [] as Origins["sites"][number][],
	};

	const site = (permission: string, fact: string, at: Path): number | null => {
		const declared = declaredFact(schema, permission, fact);
		if (declared === undefined) {
			findings.add("INVALID_NAME", [...at, "fact"]);
			return null;
		}
		const { type, flags } = declared;
		const index = sites.length;
		const deps = Object.freeze([fact]);
		const none = Object.freeze([]);
		sites.push(Object.freeze(["fact", type, flags, fact, none, deps, 1, none] as const));
		origins.sites.push(Object.freeze([index, pointer(at), pointer(at)] as const));
		return index;
	};
	/** A condition is a bool that is always there. */
	const condition = (root: number, at: Path): void => {
		const [, type, flags] = sites[root] as Site;
		const [, ...origin] = origins.sites[root] as Origins["sites"][number];
		if (type !== "bool") findings.add("TYPE_MISMATCH", at, origin);
		else if (flags !== 0) findings.add("UNIMPLEMENTED_CONSTRUCT", at, origin);
	};

	for (const [role, { scope, inherits, rules: written }] of Object.entries(roles)) {
		scopes[role] = Object.freeze({ scope, inherits });
		for (const [index, { effect, permission, fields, when }] of written.entries()) {
			const at: Path = ["roles", role, "rules", index];
			for (const [position, field] of (fields ?? []).entries())
				if (!fieldPattern(field)) findings.add("INVALID_NAME", [...at, "fields", position]);
			if (typeof permission === "object") {
				const declared = permissionSets[permission.set] !== undefined;
				if (declared) findings.add("UNIMPLEMENTED_CONSTRUCT", [...at, "permission"]);
				else findings.add("INVALID_NAME", [...at, "permission", "set"]);
				continue;
			}
			const reachable = lineage(resources, permission.split(":")[0] as string);
			if (
				!declaredPermission(resources, permission, true) ||
				(resources[scope] !== undefined && !reachable.has(scope))
			) {
				findings.add("INVALID_NAME", [...at, "permission"]);
				continue;
			}
			const whenAt = [...at, "when"];
			const root = when === null ? null : site(permission, when, whenAt);
			if (root !== null) condition(root, whenAt);
			rules.push(Object.freeze([role, index, effect, permission, fields, root, null] as const));
			origins.rules.push(Object.freeze([pointer(at), pointer(at)] as const));
		}
	}
	return Object.freeze({
		program: Object.freeze({
			format: "rolebook-ir",
			version: 1,
			env: Object.freeze({ resources, roles: Object.freeze(scopes), schema }),
			rules: Object.freeze(rules),
			sites: Object.freeze(sites),
		}),
		origins: Object.freeze({
			rules: Object.freeze(origins.rules),
			sites: Object.freeze(origins.sites),
		}),
	});
}

/**
 * What stands in for a typed condition while Core compiles the rules: a condition that is always
 * unknown, because `resource.id` is a string. Were a rule's typed condition ever overlooked, an
 * allow would not match and a deny would.
 */
const UNRESOLVED = Object.freeze({
	fact: "resource.id.unresolved",
	operator: "equals",
	value: true,
});

function siteCondition([, , , fact, , deps]: Site): TypedCondition {
	const path = splitFact(fact);
	return Object.freeze({
		readsResource: deps.some((read) => read.startsWith("resource.")),
		evaluate: (facts: FactReader) => {
			const { value } = facts(path);
			// The request was checked against the schema, so anything else is a defect.
			if (typeof value !== "boolean") throw new TypeError("a condition is not a bool");
			return value;
		},
	});
}

/**
 * Whether Core refused a policy for its size. Everything else Core checks was checked already, and
 * capture bounds the number of roles. The last text is Core's for a policy of too many nodes: a
 * stand-in condition has more of them than the typed one.
 */
function exceedsLimit(error: unknown): error is PolicyError {
	return (
		error instanceof PolicyError &&
		(error.code === "TOO_MANY_RULES" ||
			error.code === "COMPILED_LIMIT_EXCEEDED" ||
			(error.code === "MALFORMED_POLICY" &&
				error.message.endsWith("value exceeds the maximum size")))
	);
}

/**
 * Compile a complete program to the rules Core evaluates, or `undefined` when it is too large. Core
 * resolves inheritance, order and limits. It never sees a version, so no decision carries one.
 */
export function lowerProgram(
	{ env, rules, sites }: Program,
	findings: Findings,
): CompiledPolicy | undefined {
	const written = new Map(Object.keys(env.roles).map((role) => [role, [] as object[]]));
	const roots = new Map<string, number>();
	for (const [role, index, effect, permission, fields, root] of rules) {
		if (root !== null) roots.set(`${role}:${index}`, root);
		written.get(role)?.push({
			effect,
			permission,
			...(fields !== null && { fields }),
			...(root !== null && { where: UNRESOLVED }),
		});
	}
	let base: CompiledPolicy;
	try {
		base = compilePolicy({
			resources: env.resources,
			roles: Object.fromEntries(
				Object.entries(env.roles).map(([role, entry]) => [
					role,
					{ ...entry, rules: written.get(role) },
				]),
			),
		});
	} catch (error) {
		if (!exceedsLimit(error)) throw error;
		const { role } = error.location;
		findings.add("LIMIT_EXCEEDED", role === undefined ? ["roles"] : ["roles", role]);
		return undefined;
	}
	const conditions = sites.map(siteCondition);
	// A role shares the rules it inherits, so each rule is extended once.
	const extended = new Map<string, CompiledRule>();
	const extend = (rule: CompiledRule): CompiledRule => {
		const root = roots.get(rule.id);
		if (root === undefined) return rule;
		const known = extended.get(rule.id);
		if (known !== undefined) return known;
		const when = conditions[root] as TypedCondition;
		const typed: TypedCompiledRule = Object.freeze(
			Object.assign(Object.create(null), rule, { when }),
		);
		extended.set(rule.id, typed);
		return typed;
	};
	return Object.freeze({
		policy: base.policy,
		roles: new Map(
			[...base.roles].map(([role, effective]) => [role, Object.freeze(effective.map(extend))]),
		),
	});
}
