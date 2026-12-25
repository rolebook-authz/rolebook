import type {
	AllowedScopesResult,
	AuthorizationDecision,
	AuthorizationRequest,
	AuthorizationScopeFilterRequest,
	BindInput,
	CheckRequest,
	DecisionTraceEntry,
	ExplainOptions,
	ScopeFilterInvalidCode,
	ScopeFilterRequest,
} from "../src/index.js";
import {
	type CompilePolicyV2Result,
	compilePolicyV2,
	type TypedAllowedScopesResult,
	type TypedAuthorizer,
	type TypedBoundAuthorizer,
	type TypedConstruct,
	type TypedConstructInventory,
	type TypedDiagnostic,
	type TypedDiagnosticCode,
	type TypedExplanation,
	type TypedPointResult,
	type TypedProjection,
	type TypedRefusal,
} from "../src/typed.js";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assertType<T extends true>(_value?: T): void {}

// The public surface is pinned exactly.
assertType<Equal<typeof compilePolicyV2, (document: unknown) => CompilePolicyV2Result>>();
assertType<
	Equal<
		TypedDiagnosticCode,
		| "INVALID_VERSION"
		| "INVALID_SHAPE"
		| "LIMIT_EXCEEDED"
		| "CYCLIC_REFERENCE"
		| "INVALID_SCHEMA"
		| "INVALID_NAME"
		| "TYPE_MISMATCH"
		| "UNIMPLEMENTED_CONSTRUCT"
	>
>();
assertType<
	Equal<
		TypedDiagnostic,
		{
			readonly code: TypedDiagnosticCode;
			readonly source: string;
			readonly use: string;
			readonly message: string;
		}
	>
>();
assertType<
	Equal<
		TypedRefusal,
		| {
				readonly kind: "refused";
				readonly code: "FACTS_INVALID";
				readonly reason: "INVALID_DATA" | "COMPUTATION_INVALID" | "EVALUATION_LIMIT";
		  }
		| { readonly kind: "refused"; readonly code: "INTERNAL_ERROR" }
	>
>();
assertType<
	Equal<
		TypedPointResult,
		| {
				readonly kind: "decision";
				readonly decision: AuthorizationDecision;
				readonly output: null;
		  }
		| TypedRefusal
	>
>();
assertType<
	Equal<
		TypedExplanation,
		| {
				readonly kind: "decision";
				readonly decision: AuthorizationDecision;
				readonly output: null;
				readonly trace: readonly DecisionTraceEntry[];
				readonly traceTruncated: boolean;
				readonly optionsRejected?: true;
		  }
		| TypedRefusal
	>
>();
assertType<Equal<TypedAllowedScopesResult, AllowedScopesResult | TypedRefusal>>();
assertType<
	Equal<
		TypedProjection,
		| {
				readonly kind: "projection";
				readonly projected: Readonly<Record<string, unknown>>;
				readonly outputs: Readonly<Record<string, null | undefined>>;
		  }
		| {
				readonly kind: "invalid";
				readonly code: ScopeFilterInvalidCode | "RESOURCE_MISMATCH" | "INVALID_RECORD";
				readonly reason: string;
		  }
		| TypedRefusal
	>
>();
assertType<
	Equal<
		TypedBoundAuthorizer,
		{
			readonly check: (request: CheckRequest) => TypedPointResult;
			readonly explain: (request: CheckRequest, options?: ExplainOptions) => TypedExplanation;
			readonly project: (
				request: CheckRequest & { readonly field?: never },
				record: object,
			) => TypedProjection;
			readonly allowedScopes: (request: ScopeFilterRequest) => TypedAllowedScopesResult;
		}
	>
>();
assertType<
	Equal<
		TypedAuthorizer,
		{
			readonly check: (request: AuthorizationRequest) => TypedPointResult;
			readonly explain: (
				request: AuthorizationRequest,
				options?: ExplainOptions,
			) => TypedExplanation;
			readonly project: (
				request: AuthorizationRequest & { readonly field?: never },
				record: object,
			) => TypedProjection;
			readonly allowedScopes: (
				request: AuthorizationScopeFilterRequest,
			) => TypedAllowedScopesResult;
			readonly bind: (input: BindInput) => TypedBoundAuthorizer;
			readonly constructs: TypedConstructInventory;
		}
	>
>();
assertType<
	Equal<
		TypedConstructInventory,
		{ readonly version: 1; readonly constructs: readonly TypedConstruct[] }
	>
>();

export function use(request: AuthorizationRequest): boolean {
	const compiled = compilePolicyV2({});
	// @ts-expect-error There is no handle until the result is known to be one.
	void compiled.handle;
	if (!compiled.ok) return compiled.diagnostics.length === 0;
	const result = compiled.handle.check(request);
	// @ts-expect-error A refusal has no decision.
	void result.decision;
	// @ts-expect-error The handle is read-only.
	compiled.handle.check = () => result;
	const { permission, resource, subject, assignments } = request;
	const projection = compiled.handle.project({ subject, assignments, permission, resource }, {});
	// @ts-expect-error Only a projection holds data.
	void projection.projected;
	// @ts-expect-error The leaves of the record are the fields.
	compiled.handle.project({ subject, assignments, permission, resource, field: "a" }, {});
	// @ts-expect-error A record is an object.
	compiled.handle.project({ subject, assignments, permission, resource }, "a");
	return result.kind === "decision" && result.decision.allowed;
}
