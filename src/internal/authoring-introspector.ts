import type {
	AuthoringAction,
	AuthoringFact,
	AuthoringIntrospection,
	AuthoringOperatorOption,
	AuthoringResource,
	AuthoringRole,
	FactSchema,
	FactType,
} from "../authoring.js";
import type { RolebookPolicy, ValueOperator } from "../types.js";
import { analyze, LITERAL_KINDS, type LiteralKind, literalSupport } from "./authoring-analysis.js";
import type { DiagnosticResult } from "./authoring-diagnostics.js";
import {
	IMPLICIT_FACTS,
	type NormalizedDeclaration,
	resolveEffectiveFacts,
} from "./authoring-schema.js";

/** The value operators an editor offers, in presentation order. `exists` is offered separately. */
const OFFERED_OPERATORS = [
	"equals",
	"notEquals",
	"oneOf",
	"noneOf",
	"contains",
	"containsAll",
	"sizeEquals",
	"startsWith",
	"endsWith",
	"lessThan",
	"lessThanOrEqual",
	"greaterThan",
	"greaterThanOrEqual",
] as const satisfies readonly ValueOperator[];

/** The one operator an entry is typed as; `any` and an entry widened to a union offer none. */
type ExactOperator<Entry> = 0 extends 1 & Entry
	? never
	: {
			[Operator in ValueOperator]: [Entry, Operator] extends [Operator, Entry] ? Operator : never;
		}[ValueOperator];

/**
 * The operators without an entry of their own. Entries are taken off either end of the list, so a
 * spread of unknown length between them offers none. A conditional spread makes the list a union of
 * tuples: an operator missing from any of them is missing. Spreading `never` makes the whole list
 * `never`, which offers none.
 *
 * `VALUE_OPERATORS` needs both `satisfies` and the assertion. The assertion keeps a list typed
 * `never` from being assignable to the error type. `satisfies` checks every entry, because an
 * assertion alone may narrow a list that also holds something else.
 */
type Missing<Entries, Operators = ValueOperator> = [Entries] extends [never]
	? Operators
	: Entries extends readonly [infer First, ...infer Others]
		? Missing<Others, Exclude<Operators, ExactOperator<First>>>
		: Entries extends readonly [...infer Others, infer Last]
			? Missing<Others, Exclude<Operators, ExactOperator<Last>>>
			: Operators;

/** Compiles only while the list above offers every `ValueOperator`; the error names an omission. */
const VALUE_OPERATORS: [Missing<typeof OFFERED_OPERATORS>] extends [never]
	? readonly ValueOperator[]
	: readonly ValueOperator[] & {
			readonly missingOperator: Missing<typeof OFFERED_OPERATORS>;
		} = OFFERED_OPERATORS satisfies readonly ValueOperator[] as readonly ValueOperator[];

const EMPTY: readonly never[] = Object.freeze([]);

/**
 * The facts in scope for one resource type and, when given, one concrete action, keyed by path in
 * sorted order: the reserved identities, global facts, resource-scoped facts, and (for a concrete
 * action) action-scoped facts.
 */
export function effectiveFacts(
	schema: FactSchema,
	resourceType: string,
	action?: string,
): ReadonlyMap<string, NormalizedDeclaration> {
	return resolveEffectiveFacts(schema, resourceType, action);
}

/** The operators a condition on a fact of these types can use, with the literal kinds each takes. */
function operatorOptions(types: readonly FactType[]): readonly AuthoringOperatorOption[] {
	// `exists` compares nothing; its optional boolean `value` (`false`: absent) needs no kind check.
	const options: AuthoringOperatorOption[] = [
		Object.freeze({
			operator: "exists",
			operand: "none",
			literalKinds: EMPTY,
			conditionalKinds: EMPTY,
		}),
	];
	for (const operator of VALUE_OPERATORS) {
		const supported: LiteralKind[] = [];
		const conditional: LiteralKind[] = [];
		for (const kind of LITERAL_KINDS) {
			const status = literalSupport(operator, types, kind);
			if (status === "ok") supported.push(kind);
			else if (status === "conditional") conditional.push(kind);
		}
		if (supported.length + conditional.length === 0) continue;
		options.push(
			Object.freeze({
				operator,
				operand: "value",
				literalKinds: Object.freeze(supported),
				conditionalKinds: Object.freeze(conditional),
			}),
		);
	}
	return Object.freeze(options);
}

class Introspector {
	/** One frozen fact entry per distinct path and declaration, shared across scopes. */
	private readonly facts = new Map<string, AuthoringFact>();
	/** One frozen operator table per distinct type list. */
	private readonly operators = new Map<string, readonly AuthoringOperatorOption[]>();

	constructor(
		private readonly policy: RolebookPolicy,
		private readonly schema: FactSchema,
	) {}

	private fact(path: string, declaration: NormalizedDeclaration): AuthoringFact {
		const types = JSON.stringify(declaration.types);
		const key = `${path}\u0000${types}\u0000${declaration.required}`;
		let fact = this.facts.get(key);
		if (fact === undefined) {
			let operators = this.operators.get(types);
			if (operators === undefined) {
				operators = operatorOptions(declaration.types);
				this.operators.set(types, operators);
			}
			fact = Object.freeze({
				path,
				types: declaration.types,
				required: declaration.required,
				implicit: IMPLICIT_FACTS.has(path),
				operators,
			});
			this.facts.set(key, fact);
		}
		return fact;
	}

	private scope(resourceType: string, action?: string): readonly AuthoringFact[] {
		const scope: AuthoringFact[] = [];
		for (const [path, declaration] of effectiveFacts(this.schema, resourceType, action))
			scope.push(this.fact(path, declaration));
		return Object.freeze(scope);
	}

	resource(type: string): AuthoringResource {
		const definition = this.policy.resources[type] as RolebookPolicy["resources"][string];
		const actions: AuthoringAction[] = definition.actions.map((name) =>
			Object.freeze({ name, permission: `${type}:${name}`, facts: this.scope(type, name) }),
		);
		const roles: string[] = [];
		const fieldPatterns = new Set<string>();
		for (const [name, role] of this.roleEntries()) {
			if (role.scope === type) roles.push(name);
			for (const rule of role.rules)
				if (rule.permission.slice(0, rule.permission.indexOf(":")) === type)
					for (const pattern of rule.fields ?? EMPTY) fieldPatterns.add(pattern);
		}
		return Object.freeze({
			type,
			parent: definition.parent ?? null,
			recursive: definition.recursive === true,
			actions: Object.freeze(actions),
			permissions: Object.freeze([...actions.map((action) => action.permission), `${type}:*`]),
			fieldPatterns: Object.freeze([...fieldPatterns].sort()),
			roles: Object.freeze(roles),
			facts: this.scope(type),
		});
	}

	role(name: string, role: RolebookPolicy["roles"][string]): AuthoringRole {
		return Object.freeze({
			name,
			scope: role.scope,
			inherits: Object.freeze([...(role.inherits ?? EMPTY)]),
			permissions: Object.freeze([...new Set(role.rules.map((rule) => rule.permission))].sort()),
		});
	}

	roleEntries(): [string, RolebookPolicy["roles"][string]][] {
		const roles = this.policy.roles as Readonly<Record<string, RolebookPolicy["roles"][string]>>;
		return Object.keys(roles)
			.sort()
			.map((name) => [name, roles[name] as RolebookPolicy["roles"][string]]);
	}

	introspect(analysis: DiagnosticResult): AuthoringIntrospection {
		return Object.freeze({
			ok: analysis.ok,
			schemaId: this.schema.id,
			policyVersion: this.policy.version ?? null,
			resources: Object.freeze(
				Object.keys(this.policy.resources)
					.sort()
					.map((type) => this.resource(type)),
			),
			roles: Object.freeze(this.roleEntries().map(([name, role]) => this.role(name, role))),
			diagnostics: analysis.diagnostics,
			truncated: analysis.truncated,
		});
	}
}

/**
 * Analyse the policy once, exactly as `analyzePolicy` does, and describe what an editor may offer
 * for it. A schema that is not a handle or a policy Core rejects yields an empty, failed view
 * carrying the one structural diagnostic. Never throws.
 */
export function introspect(policy: unknown, schema: unknown): AuthoringIntrospection {
	const { result, policy: compiled } = analyze(policy, schema);
	if (compiled === undefined)
		return Object.freeze({
			ok: false,
			schemaId: result.diagnostics[0]?.code === "INVALID_POLICY" ? (schema as FactSchema).id : null,
			policyVersion: null,
			resources: EMPTY,
			roles: EMPTY,
			diagnostics: result.diagnostics,
			truncated: result.truncated,
		});
	return new Introspector(compiled, schema as FactSchema).introspect(result);
}
