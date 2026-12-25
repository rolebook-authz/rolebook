/**
 * Typed policies, opt-in and separate from the policy format `definePolicy` takes: every fact a
 * rule reads is declared, and every request is checked against those declarations before a rule
 * runs. Core's roles, inheritance, scopes, field rules and precedence apply unchanged.
 */
import { captureDocument, Findings } from "./internal/typed/capture.js";
import { checkSize, emitProgram, lowerProgram } from "./internal/typed/emit.js";
import { createHandle } from "./internal/typed/handle.js";
import { checkNames, checkReferences, factValidator } from "./internal/typed/program.js";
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
} from "./types.js";

/** Why a document was refused. More codes may be added. */
export type TypedDiagnosticCode =
	/** `format` or `version` is not the one this compiler reads. Reported alone. */
	| "INVALID_VERSION"
	/** A wrong, missing or unrecognized key, or a value of the wrong form. */
	| "INVALID_SHAPE"
	/** A count, a length or the compiled size is beyond its limit. */
	| "LIMIT_EXCEEDED"
	/** An object contains itself, or resource parents or inherited roles form a cycle. */
	| "CYCLIC_REFERENCE"
	/** A declaration is malformed, repeated, missing, or replaces a built-in `type` or `id`. */
	| "INVALID_SCHEMA"
	/** A name is unsafe, not declared, or not available where it is used. */
	| "INVALID_NAME"
	/** A rule's condition reads a declared fact that is never a `bool`. */
	| "TYPE_MISMATCH"
	/** The document is well formed but uses a construct this version does not implement. */
	| "UNIMPLEMENTED_CONSTRUCT";

export interface TypedDiagnostic {
	readonly code: TypedDiagnosticCode;
	/** RFC 6901 pointer to where the problem is written. The empty pointer is the document. */
	readonly source: string;
	/** RFC 6901 pointer to where it takes effect. Equal to `source` unless a rule uses it from elsewhere. */
	readonly use: string;
	/** A fixed text. It never contains a value from the document. */
	readonly message: string;
}

/** A construct the compiler recognizes, and whether a document may use it. */
export interface TypedConstruct {
	readonly kind: "document" | "type" | "expression" | "operator";
	readonly name: string;
	readonly status: "implemented" | "unimplemented";
}

/** Every construct the compiler recognizes. `version` changes with the meaning of an entry. */
export interface TypedConstructInventory {
	readonly version: 1;
	readonly constructs: readonly TypedConstruct[];
}

/**
 * The request was not decided. Treat it as a denial. `FACTS_INVALID` means that a declared fact is
 * missing or has the wrong type, or that an undeclared attribute was supplied. No refusal says which.
 */
export type TypedRefusal =
	| {
			readonly kind: "refused";
			readonly code: "FACTS_INVALID";
			readonly reason: "INVALID_DATA" | "COMPUTATION_INVALID" | "EVALUATION_LIMIT";
	  }
	| { readonly kind: "refused"; readonly code: "INTERNAL_ERROR" };

export type TypedPointResult =
	| {
			readonly kind: "decision";
			/** The decision Core makes, unchanged. A `kind` of `decision` is not a grant. */
			readonly decision: AuthorizationDecision;
			/** Reserved for the winning rule's annotation. */
			readonly output: null;
	  }
	| TypedRefusal;

export type TypedExplanation =
	| {
			readonly kind: "decision";
			readonly decision: AuthorizationDecision;
			readonly output: null;
			/** The evaluated rules in order. It holds no fact value. */
			readonly trace: readonly DecisionTraceEntry[];
			readonly traceTruncated: boolean;
			/** Present, and `true`, only when `explain` received options it does not accept. */
			readonly optionsRejected?: true;
	  }
	| TypedRefusal;

/** Core's scope result, or a refusal. A refusal never means "no scopes". */
export type TypedAllowedScopesResult = AllowedScopesResult | TypedRefusal;

/** The permitted part of one record, or why there is none. Nothing is ever returned beside a failure. */
export type TypedProjection =
	| {
			readonly kind: "projection";
			/** A fresh copy that holds only the leaves a check allowed. It may be empty. */
			readonly projected: Readonly<Record<string, unknown>>;
			/** One entry per leaf of `projected`, by its path. Reserved for the winning rule's annotation. */
			readonly outputs: Readonly<Record<string, null | undefined>>;
	  }
	| {
			/** Core denied the request before any rule ran, or the record cannot be projected. */
			readonly kind: "invalid";
			readonly code: ScopeFilterInvalidCode | "RESOURCE_MISMATCH" | "INVALID_RECORD";
			readonly reason: string;
	  }
	| TypedRefusal;

export interface TypedBoundAuthorizer {
	readonly check: (request: CheckRequest) => TypedPointResult;
	readonly explain: (request: CheckRequest, options?: ExplainOptions) => TypedExplanation;
	/**
	 * Copy the leaves of `record` that a check of their own path allows. `field` is not accepted.
	 * An allow rule without `fields` also releases columns added later.
	 */
	readonly project: (
		request: CheckRequest & { readonly field?: never },
		record: object,
	) => TypedProjection;
	readonly allowedScopes: (request: ScopeFilterRequest) => TypedAllowedScopesResult;
}

export interface TypedAuthorizer {
	readonly check: (request: AuthorizationRequest) => TypedPointResult;
	readonly explain: (request: AuthorizationRequest, options?: ExplainOptions) => TypedExplanation;
	/**
	 * Copy the leaves of `record` that a check of their own path allows. `field` is not accepted.
	 * An allow rule without `fields` also releases columns added later.
	 */
	readonly project: (
		request: AuthorizationRequest & { readonly field?: never },
		record: object,
	) => TypedProjection;
	readonly allowedScopes: (request: AuthorizationScopeFilterRequest) => TypedAllowedScopesResult;
	/** Capture one subject, its assignments and its context for several requests. */
	readonly bind: (input: BindInput) => TypedBoundAuthorizer;
	readonly constructs: TypedConstructInventory;
}

export type CompilePolicyV2Result =
	| { readonly ok: true; readonly handle: TypedAuthorizer }
	| {
			readonly ok: false;
			/** In document order: map keys sorted by UTF-16 code unit, then array positions. */
			readonly diagnostics: readonly TypedDiagnostic[];
			/** True when there were more than the 64 diagnostics listed. */
			readonly truncated: boolean;
	  };

/**
 * Compile a `rolebook-policy` document of version 2. The document is read once, without running a
 * getter, and later changes to it have no effect. There is no handle if anything is wrong with it.
 */
export function compilePolicyV2(document: unknown): CompilePolicyV2Result {
	const findings = new Findings();
	const captured = captureDocument(document, findings);
	if (captured === undefined) return findings.failure();
	checkReferences(captured, findings);
	checkSize(captured, findings);
	if (findings.malformed) return findings.failure();
	checkNames(captured, findings);
	const { program } = emitProgram(captured, findings);
	if (findings.any) return findings.failure();
	return Object.freeze({
		ok: true,
		handle: createHandle(lowerProgram(program), factValidator(captured.schema)),
	});
}
