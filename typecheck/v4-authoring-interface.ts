import {
	type AuthoringAction,
	type AuthoringFact,
	type AuthoringIntrospection,
	type AuthoringOperatorOption,
	type AuthoringResource,
	type AuthoringRole,
	type AuthoringValueKind,
	analyzePolicy,
	type CompilePolicyResult,
	compilePolicy,
	type CompileStrictPointResult,
	compileStrictPoint,
	type Diagnostic,
	type DiagnosticCode,
	defineFactSchema,
	type EditorDiagnostic,
	type FactDeclaration,
	type FactDeclarations,
	type FactScalarType,
	type FactSchema,
	FactSchemaError,
	type FactSchemaResource,
	type FactType,
	introspectAuthoring,
	type PolicyAnalysis,
	type StrictPointAuthorizer,
	type StrictPointResult,
	toEditorDiagnostics,
	type ValidateFactsResult,
	validateFacts,
} from "../src/authoring.js";
import type {
	AuthorizationDecision,
	AuthorizationRequest,
	FactPath,
	RolebookPolicy,
	ValueOperator,
} from "../src/index.js";
import type { StrictCompile } from "../src/internal/strict-policy.js";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
function assertType<T extends true>(_value?: T): void {}

// The public function signatures are pinned exactly.
assertType<Equal<typeof defineFactSchema, (input: unknown) => FactSchema>>();
assertType<Equal<typeof analyzePolicy, (policy: unknown, schema: FactSchema) => PolicyAnalysis>>();
assertType<
	Equal<typeof compilePolicy, (policy: unknown, schema: FactSchema) => CompilePolicyResult>
>();
assertType<
	Equal<
		typeof compileStrictPoint,
		(policy: unknown, schema: FactSchema) => CompileStrictPointResult
	>
>();
assertType<
	Equal<
		typeof validateFacts,
		(
			schema: FactSchema,
			facts: {
				readonly subject: import("../src/index.js").Subject;
				readonly resource: import("../src/index.js").TrustedResource;
				readonly action?: string;
				readonly context?: Readonly<Record<string, unknown>>;
			},
		) => ValidateFactsResult
	>
>();
assertType<
	Equal<
		typeof toEditorDiagnostics,
		(diagnostics: readonly Diagnostic[]) => readonly EditorDiagnostic[]
	>
>();

assertType<
	Equal<
		DiagnosticCode,
		| "INVALID_SCHEMA"
		| "INVALID_POLICY"
		| "UNKNOWN_FACT"
		| "INCOMPATIBLE_OPERANDS"
		| "POSSIBLY_UNSUPPORTED_OPERANDS"
		| "DUPLICATE_RULE"
		| "INVALID_FACTS"
		| "MISSING_REQUIRED_FACT"
		| "FACT_TYPE_MISMATCH"
	>
>();
assertType<
	Equal<
		Diagnostic,
		{
			readonly severity: "error" | "warning";
			readonly code: DiagnosticCode;
			readonly pointer: string;
			readonly message: string;
		}
	>
>();
assertType<
	Equal<
		EditorDiagnostic,
		{
			readonly pointer: string;
			readonly severity: "error" | "warning";
			readonly code: DiagnosticCode;
			readonly message: string;
		}
	>
>();
assertType<
	Equal<
		PolicyAnalysis,
		{
			readonly ok: boolean;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
		}
	>
>();
assertType<Equal<ValidateFactsResult, PolicyAnalysis>>();
assertType<
	Equal<
		Extract<CompilePolicyResult, { ok: true }>,
		{
			readonly ok: true;
			readonly policy: RolebookPolicy;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
		}
	>
>();
assertType<
	Equal<
		Extract<CompilePolicyResult, { ok: false }>,
		{ readonly ok: false; readonly diagnostics: readonly Diagnostic[]; readonly truncated: boolean }
	>
>();
assertType<
	Equal<
		StrictPointResult,
		| { readonly kind: "decision"; readonly decision: AuthorizationDecision }
		| { readonly kind: "refused"; readonly code: "FACTS_INVALID" | "INTERNAL_ERROR" }
	>
>();
assertType<
	Equal<
		StrictPointAuthorizer,
		{ readonly check: (request: AuthorizationRequest) => StrictPointResult }
	>
>();
assertType<
	Equal<
		CompileStrictPointResult,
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
		  }
	>
>();
// The public types repeat the internal ones, so that no declaration file refers to the internals.
assertType<MutuallyAssignable<StrictCompile, CompileStrictPointResult>>();
assertType<
	Equal<FactScalarType, "string" | "number" | "integer" | "iso-date" | "boolean" | "null">
>();
assertType<
	Equal<
		FactType,
		| "string"
		| "number"
		| "integer"
		| "iso-date"
		| "boolean"
		| "null"
		| "object"
		| "json"
		| {
				readonly array: "string" | "number" | "integer" | "iso-date" | "boolean" | "null" | "json";
		  }
	>
>();
assertType<
	Equal<FactDeclaration, { readonly types: readonly FactType[]; readonly required?: boolean }>
>();
assertType<
	Equal<
		FactSchema,
		{
			readonly format: "rolebook-fact-schema";
			readonly version: 1;
			readonly id: string;
			readonly facts: FactDeclarations;
			readonly resources?: Readonly<Record<string, FactSchemaResource>>;
		}
	>
>();
assertType<
	Equal<
		FactDeclarations,
		Readonly<Record<FactPath, { readonly types: readonly FactType[]; readonly required: boolean }>>
	>
>();
assertType<
	Equal<
		FactSchemaResource,
		{
			readonly facts?: FactDeclarations;
			readonly actions?: Readonly<Record<string, FactDeclarations>>;
		}
	>
>();

const schema = defineFactSchema({
	format: "rolebook-fact-schema",
	version: 1,
	id: "app",
	facts: { "subject.team": { types: ["string"] } },
});

// The handle is read-only.
// @ts-expect-error schema handles are readonly
schema.id = "other";
// @ts-expect-error fact declarations are readonly
schema.facts["subject.team"] = { types: ["number"], required: false };

const compiled = compilePolicy({}, schema);
if (compiled.ok) {
	const policy: RolebookPolicy = compiled.policy;
	void policy;
} else {
	// @ts-expect-error a failed compilation carries no policy
	void compiled.policy;
}

const strict = compileStrictPoint({}, schema);
if (strict.ok) {
	const point = strict.authorizer.check({} as AuthorizationRequest);
	if (point.kind === "decision") {
		const allowed: boolean = point.decision.allowed;
		void allowed;
		// @ts-expect-error a decision carries no refusal code
		void point.code;
	} else {
		// @ts-expect-error a refusal carries no decision
		void point.decision;
	}
	// @ts-expect-error the authorizer offers no binding
	void strict.authorizer.bind;
	// @ts-expect-error the authorizer offers no explanation
	void strict.authorizer.explain;
} else {
	// @ts-expect-error a failed compilation carries no authorizer
	void strict.authorizer;
}

const analysis = analyzePolicy({}, schema);
// @ts-expect-error diagnostics are readonly
analysis.diagnostics.push({ severity: "error", code: "INVALID_POLICY", pointer: "", message: "" });

validateFacts(schema, {
	subject: { type: "user", id: "u" },
	resource: { ref: { type: "doc", id: "d" }, ancestors: [], attributes: {} },
	context: { region: "eu" },
});
validateFacts(schema, {
	subject: { type: "user", id: "u" },
	// @ts-expect-error validateFacts requires a complete TrustedResource
	resource: { ref: { type: "doc", id: "d" } },
});

const editor: readonly EditorDiagnostic[] = toEditorDiagnostics(analysis.diagnostics);
void editor;

try {
	defineFactSchema({});
} catch (error) {
	if (error instanceof FactSchemaError) {
		const code: "INVALID_SCHEMA" = error.code;
		const diagnostics: readonly Diagnostic[] = error.diagnostics;
		const truncated: boolean = error.truncated;
		void [code, diagnostics, truncated];
		// @ts-expect-error the error code is readonly
		error.code = "INVALID_SCHEMA";
	}
}

// @ts-expect-error a severity outside the union is not a diagnostic
const wrong: Diagnostic = { severity: "info", code: "UNKNOWN_FACT", pointer: "", message: "" };
void wrong;

assertType<
	Equal<typeof introspectAuthoring, (policy: unknown, schema: FactSchema) => AuthoringIntrospection>
>();
assertType<
	Equal<AuthoringValueKind, "string" | "number" | "boolean" | "null" | "object" | "array">
>();
assertType<
	Equal<
		AuthoringOperatorOption,
		{
			readonly operator: ValueOperator | "exists";
			readonly operand: "none" | "value";
			readonly literalKinds: readonly AuthoringValueKind[];
			readonly conditionalKinds: readonly AuthoringValueKind[];
		}
	>
>();
assertType<
	Equal<
		AuthoringFact,
		{
			readonly path: string;
			readonly types: readonly FactType[];
			readonly required: boolean;
			readonly implicit: boolean;
			readonly operators: readonly AuthoringOperatorOption[];
		}
	>
>();
assertType<
	Equal<
		AuthoringAction,
		{ readonly name: string; readonly permission: string; readonly facts: readonly AuthoringFact[] }
	>
>();
assertType<
	Equal<
		AuthoringResource,
		{
			readonly type: string;
			readonly parent: string | null;
			readonly recursive: boolean;
			readonly actions: readonly AuthoringAction[];
			readonly permissions: readonly string[];
			readonly fieldPatterns: readonly string[];
			readonly roles: readonly string[];
			readonly facts: readonly AuthoringFact[];
		}
	>
>();
assertType<
	Equal<
		AuthoringRole,
		{
			readonly name: string;
			readonly scope: string;
			readonly inherits: readonly string[];
			readonly permissions: readonly string[];
		}
	>
>();
assertType<
	Equal<
		AuthoringIntrospection,
		{
			readonly ok: boolean;
			readonly schemaId: string | null;
			readonly policyVersion: string | null;
			readonly resources: readonly AuthoringResource[];
			readonly roles: readonly AuthoringRole[];
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
		}
	>
>();

const view = introspectAuthoring({}, schema);
const pickerDiagnostics: readonly EditorDiagnostic[] = toEditorDiagnostics(view.diagnostics);
void pickerDiagnostics;
// @ts-expect-error the view is readonly
view.resources = [];
