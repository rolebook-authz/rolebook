/**
 * Optional authoring checks: typed fact schemas, static policy diagnostics, fact validation, and
 * strict point checks.
 *
 * `compileStrictPoint` is the one function here that authorizes. Its authorizer can refuse a
 * request before any rule runs, and otherwise returns the decision Core's `check` gives, so it
 * never grants more than `check` grants. Every other function is advisory: it changes nothing about
 * how Core evaluates a policy, and its result is never a grant.
 *
 * A policy Core accepts stays accepted by Core even when these checks reject it. No check here can
 * prove that facts are fresh or where they came from. `validateFacts` performs no authorization: an
 * application decides for itself whether to stop, and return unavailable or deny, before it binds.
 */
import { analyze } from "./internal/authoring-analysis.js";
import {
	DIAGNOSTIC_DEFINITIONS,
	MAX_DIAGNOSTIC_MESSAGE,
	MAX_DIAGNOSTIC_POINTER,
	MAX_DIAGNOSTICS,
} from "./internal/authoring-diagnostics.js";
import { validate } from "./internal/authoring-facts.js";
import { introspect } from "./internal/authoring-introspector.js";
import { defineSchema } from "./internal/authoring-schema.js";
import { hasOwn, plain } from "./internal/input.js";
import { compileStrictPolicy } from "./internal/strict-policy.js";
import type {
	AuthorizationDecision,
	AuthorizationRequest,
	FactPath,
	RolebookPolicy,
	Subject,
	TrustedResource,
	ValueOperator,
} from "./types.js";

/**
 * A scalar declared type. `integer` is a safe integer number. `iso-date` is a string holding a
 * real Gregorian calendar date `YYYY-MM-DD` with a year from `0001` to `9999`; such strings order
 * chronologically under Core's string comparisons.
 */
export type FactScalarType = "string" | "number" | "integer" | "iso-date" | "boolean" | "null";

/**
 * One declared type. `json` must appear alone; at most one array descriptor per declaration. A
 * refinement and the type it refines (`integer` with `number`, `iso-date` with `string`) may not
 * be declared together.
 */
export type FactType =
	| FactScalarType
	| "object"
	| "json"
	| { readonly array: FactScalarType | "json" };

/** A fact declaration as written. `required` concerns presence, not non-null, and defaults false. */
export interface FactDeclaration {
	readonly types: readonly FactType[];
	readonly required?: boolean;
}

/** A normalized declaration map: sorted paths, `required` explicit. */
export type FactDeclarations = Readonly<
	Record<FactPath, { readonly types: readonly FactType[]; readonly required: boolean }>
>;

/**
 * The facts one resource type adds: `facts` for every action on it, and `actions` for one action
 * each. An absent block declares nothing and is omitted from the normalized handle.
 */
export interface FactSchemaResource {
	readonly facts?: FactDeclarations;
	readonly actions?: Readonly<Record<string, FactDeclarations>>;
}

/**
 * A validated, normalized and frozen schema handle from `defineFactSchema`. Its shape is exactly
 * the normalized schema with `required` explicit; `resources` is present only when declared. Only
 * handles this module produced are accepted; a serialized handle must be passed through
 * `defineFactSchema` again.
 */
export interface FactSchema {
	readonly format: "rolebook-fact-schema";
	readonly version: 1;
	readonly id: string;
	readonly facts: FactDeclarations;
	readonly resources?: Readonly<Record<string, FactSchemaResource>>;
}

export type DiagnosticCode =
	| "INVALID_SCHEMA"
	| "INVALID_POLICY"
	| "UNKNOWN_FACT"
	| "INCOMPATIBLE_OPERANDS"
	| "POSSIBLY_UNSUPPORTED_OPERANDS"
	| "DUPLICATE_RULE"
	| "INVALID_FACTS"
	| "MISSING_REQUIRED_FACT"
	| "FACT_TYPE_MISMATCH";

/**
 * One finding. `pointer` is an RFC 6901 JSON Pointer relative to the operation's input, not a
 * line or column. `message` is a fixed template per code that never contains a value; key on
 * `code`, `severity` and `pointer`, since message wording may change between versions.
 */
export interface Diagnostic {
	readonly severity: "error" | "warning";
	readonly code: DiagnosticCode;
	readonly pointer: string;
	readonly message: string;
}

/** `ok` is false when any error was found, including one omitted after the 128-entry cap. */
export interface PolicyAnalysis {
	readonly ok: boolean;
	readonly diagnostics: readonly Diagnostic[];
	readonly truncated: boolean;
}

export type CompilePolicyResult =
	| {
			readonly ok: true;
			readonly policy: RolebookPolicy;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
	  };

/**
 * What a strict point check answers. `decision` holds the decision Core's `check` gives for the
 * same request, allowed or denied. `refused` means no rule ran and there is no decision, so it is
 * never a grant: `FACTS_INVALID` when a required fact in scope is missing, or a declared fact that is
 * present matches none of its types, and `INTERNAL_ERROR` when the facts could not be judged. A
 * missing optional fact is not a refusal. A malformed request, a wrong target or an invalid
 * assignment is Core's ordinary denial, returned as a `decision` before the facts are validated.
 */
export type StrictPointResult =
	| { readonly kind: "decision"; readonly decision: AuthorizationDecision }
	| { readonly kind: "refused"; readonly code: "FACTS_INVALID" | "INTERNAL_ERROR" };

/** One-shot point checks over declared facts. It offers no binding, explanation or enforcement. */
export interface StrictPointAuthorizer {
	readonly check: (request: AuthorizationRequest) => StrictPointResult;
}

export type CompileStrictPointResult =
	| {
			readonly ok: true;
			readonly authorizer: StrictPointAuthorizer;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
	  };

export interface ValidateFactsResult {
	readonly ok: boolean;
	readonly diagnostics: readonly Diagnostic[];
	readonly truncated: boolean;
}

/** A diagnostic for an editor. The pointer is still a JSON Pointer, not a source position. */
export interface EditorDiagnostic {
	readonly pointer: string;
	readonly severity: "error" | "warning";
	readonly code: DiagnosticCode;
	readonly message: string;
}

/** Thrown only by `defineFactSchema`. The message is fixed; the diagnostics say where. */
export class FactSchemaError extends Error {
	declare readonly code: "INVALID_SCHEMA";
	declare readonly diagnostics: readonly Diagnostic[];
	declare readonly truncated: boolean;

	constructor(diagnostics: readonly Diagnostic[], truncated: boolean) {
		super("Invalid Rolebook fact schema");
		this.name = "FactSchemaError";
		Object.defineProperties(this, {
			code: { value: "INVALID_SCHEMA", enumerable: true },
			diagnostics: { value: Object.freeze([...diagnostics]), enumerable: true },
			truncated: { value: truncated, enumerable: true },
		});
	}
}

/** Validate, copy and freeze a fact schema. Throws `FactSchemaError` for malformed input. */
export function defineFactSchema(input: unknown): FactSchema {
	const definition = defineSchema(input);
	if (!definition.ok)
		throw new FactSchemaError(definition.result.diagnostics, definition.result.truncated);
	return definition.schema;
}

/** Validate the policy with `definePolicy` and report schema diagnostics. Never throws. */
export function analyzePolicy(policy: unknown, schema: FactSchema): PolicyAnalysis {
	return analyze(policy, schema).result;
}

/**
 * `definePolicy` output when the analysis finds no error; warnings do not prevent it. The policy
 * is the same compiled policy `definePolicy` returns for the same input without a schema.
 */
export function compilePolicy(policy: unknown, schema: FactSchema): CompilePolicyResult {
	const { result, policy: compiled } = analyze(policy, schema);
	if (!result.ok || compiled === undefined) return result as CompilePolicyResult;
	return Object.freeze({
		ok: true,
		policy: compiled,
		diagnostics: result.diagnostics,
		truncated: result.truncated,
	});
}

/**
 * Bind a policy to a fact schema. The returned authorizer validates every declared fact in scope
 * for a request, whether or not a rule reads it, before any rule runs. Beyond the errors
 * `compilePolicy` finds, an `equals`, `notEquals` or literal `oneOf` or `noneOf` comparison whose
 * declared types and operand can never share a value is `INCOMPATIBLE_OPERANDS`. Never throws.
 */
export function compileStrictPoint(policy: unknown, schema: FactSchema): CompileStrictPointResult {
	return compileStrictPolicy(policy, schema);
}

/**
 * Validate a copied, bounded snapshot of request facts against the schema facts in scope for the
 * resource's type and, when given, the action: pass the exact concrete action of the permission
 * being checked. This performs no authorization and cannot prove freshness or provenance, so a
 * passing result is never a grant.
 */
export function validateFacts(
	schema: FactSchema,
	facts: {
		readonly subject: Subject;
		readonly resource: TrustedResource;
		readonly action?: string;
		readonly context?: Readonly<Record<string, unknown>>;
	},
): ValidateFactsResult {
	return validate(schema, facts);
}

const EDITOR_KEYS = ["severity", "code", "pointer", "message"] as const;
const POINTER = /^(?:\/(?:[^~/]|~[01])*)*$/;

function invalidDiagnostics(): never {
	throw new TypeError("Invalid diagnostics");
}

function dataProperty(value: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable)
		invalidDiagnostics();
	return descriptor.value;
}

function editorDiagnostic(value: unknown): EditorDiagnostic {
	if (!plain(value)) invalidDiagnostics();
	const keys = Reflect.ownKeys(value);
	if (keys.length !== EDITOR_KEYS.length || !EDITOR_KEYS.every((key) => hasOwn(value, key)))
		invalidDiagnostics();
	const [severity, code, at, message] = EDITOR_KEYS.map((key) => dataProperty(value, key));
	if (
		typeof code !== "string" ||
		!hasOwn(DIAGNOSTIC_DEFINITIONS, code) ||
		DIAGNOSTIC_DEFINITIONS[code as DiagnosticCode].severity !== severity ||
		typeof at !== "string" ||
		at.length > MAX_DIAGNOSTIC_POINTER ||
		!POINTER.test(at) ||
		typeof message !== "string" ||
		message.length === 0 ||
		message.length > MAX_DIAGNOSTIC_MESSAGE
	)
		invalidDiagnostics();
	return Object.freeze({
		pointer: at,
		severity: severity as EditorDiagnostic["severity"],
		code: code as DiagnosticCode,
		message,
	});
}

/**
 * Map diagnostics to editor entries, in order, as fresh frozen copies. Reads no source file.
 * Throws `TypeError("Invalid diagnostics")` for malformed input or more than 128 entries.
 */
export function toEditorDiagnostics(
	diagnostics: readonly Diagnostic[],
): readonly EditorDiagnostic[] {
	try {
		if (!Array.isArray(diagnostics)) invalidDiagnostics();
		const length = Object.getOwnPropertyDescriptor(diagnostics, "length")?.value;
		if (
			typeof length !== "number" ||
			!Number.isSafeInteger(length) ||
			length < 0 ||
			length > MAX_DIAGNOSTICS ||
			Reflect.ownKeys(diagnostics).length !== length + 1
		)
			invalidDiagnostics();
		const result: EditorDiagnostic[] = [];
		for (let index = 0; index < length; index++)
			result.push(editorDiagnostic(dataProperty(diagnostics, String(index))));
		return Object.freeze(result);
	} catch {
		invalidDiagnostics();
	}
}

/** A literal operand's JSON kind. A `string` literal here means a non-empty string. */
export type AuthoringValueKind = "string" | "number" | "boolean" | "null" | "object" | "array";

/**
 * One operator an editor may offer for a fact. `exists` takes no comparison operand (`operand` is
 * `"none"`); its optional boolean `value` defaults to `true`, and `value: false` holds when the
 * fact is absent. For a value operator, `literalKinds` are the literal kinds `analyzePolicy` accepts without a diagnostic and
 * `conditionalKinds` those it accepts with `POSSIBLY_UNSUPPORTED_OPERANDS`; an operator no literal
 * kind can satisfy is left out. Comparisons against another fact are still checked only by
 * `analyzePolicy`.
 */
export interface AuthoringOperatorOption {
	readonly operator: ValueOperator | "exists";
	readonly operand: "none" | "value";
	readonly literalKinds: readonly AuthoringValueKind[];
	readonly conditionalKinds: readonly AuthoringValueKind[];
}

/** A fact in scope. `implicit` marks the reserved identities (`subject.id`, `resource.type`, ...). */
export interface AuthoringFact {
	readonly path: string;
	readonly types: readonly FactType[];
	readonly required: boolean;
	readonly implicit: boolean;
	readonly operators: readonly AuthoringOperatorOption[];
}

/** One declared action of a resource type, with the facts in scope for a rule on it. */
export interface AuthoringAction {
	readonly name: string;
	readonly permission: string;
	readonly facts: readonly AuthoringFact[];
}

/**
 * One resource type. `permissions` lists every concrete permission and then the `type:*`
 * wildcard. `fieldPatterns` are the distinct field patterns the policy's rules already use on this
 * type. `roles` are the roles scoped to it. `facts` are those in scope for a wildcard rule.
 */
export interface AuthoringResource {
	readonly type: string;
	readonly parent: string | null;
	readonly recursive: boolean;
	readonly actions: readonly AuthoringAction[];
	readonly permissions: readonly string[];
	readonly fieldPatterns: readonly string[];
	readonly roles: readonly string[];
	readonly facts: readonly AuthoringFact[];
}

/** One role, with the distinct permissions its own rules name. */
export interface AuthoringRole {
	readonly name: string;
	readonly scope: string;
	readonly inherits: readonly string[];
	readonly permissions: readonly string[];
}

/**
 * Editor metadata for one policy and fact schema, deeply frozen. `ok`, `diagnostics` and
 * `truncated` are exactly `analyzePolicy`'s, so `toEditorDiagnostics(view.diagnostics)` renders
 * them next to the pickers. When the schema is not a handle or Core rejects the policy, `ok` is
 * false, `resources` and `roles` are empty, and the single structural diagnostic says why.
 * Resources and roles are sorted by name; actions keep their declared order.
 */
export interface AuthoringIntrospection {
	readonly ok: boolean;
	/** The schema's `id`, or null when the schema is not a handle. */
	readonly schemaId: string | null;
	readonly policyVersion: string | null;
	readonly resources: readonly AuthoringResource[];
	readonly roles: readonly AuthoringRole[];
	readonly diagnostics: readonly Diagnostic[];
	readonly truncated: boolean;
}

/**
 * Describe what a policy editor may offer for this policy and schema: resource types, actions and
 * permissions, field patterns in use, roles, and the facts in scope with the operators each one's
 * declared types allow. The policy is validated with `definePolicy` once and analysed exactly as
 * `analyzePolicy` does. UI metadata only: nothing here is a grant or changes how Core evaluates.
 * Never throws.
 */
export function introspectAuthoring(policy: unknown, schema: FactSchema): AuthoringIntrospection {
	return introspect(policy, schema);
}
