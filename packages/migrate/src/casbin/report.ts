/** The bounds one analysis works within. Input past any of them is refused, never read in part. */
export const CASBIN_LIMITS = Object.freeze({
	/** UTF-8 bytes of the model. */
	modelBytes: 65_536,
	/** UTF-8 bytes of the policy CSV. */
	policyBytes: 1_048_576,
	/** UTF-8 bytes of one line, without its line ending. */
	lineBytes: 4_096,
	/** Policy lines that are neither blank nor a comment. */
	policyRows: 10_000,
	/** One step for each line, matcher or effect token, CSV field, and role graph node and link. */
	steps: 100_000,
	/** Findings one report holds. */
	findings: 128,
});

/** Every code a finding can carry. */
export type CasbinFindingCode =
	| "MODEL_TOO_LARGE"
	| "POLICY_TOO_LARGE"
	| "LINE_TOO_LONG"
	| "ROW_LIMIT_EXCEEDED"
	| "WORK_LIMIT_EXCEEDED"
	| "INVALID_UNICODE"
	| "CONTROL_CHARACTER"
	| "UNSUPPORTED_WHITESPACE"
	| "MALFORMED_MODEL"
	| "UNKNOWN_SECTION"
	| "DUPLICATE_SECTION"
	| "UNKNOWN_DEFINITION"
	| "DUPLICATE_DEFINITION"
	| "MISSING_DEFINITION"
	| "UNKNOWN_EFFECT"
	| "MALFORMED_MATCHER"
	| "MALFORMED_ROW"
	| "AMBIGUOUS_FIELD"
	| "EMPTY_FIELD"
	| "UNKNOWN_RECORD_TYPE"
	| "ROW_ARITY"
	| "UNKNOWN_ROW_EFFECT"
	| "INLINE_COMMENT"
	| "MULTIPLE_DEFINITIONS"
	| "UNSUPPORTED_REQUEST_DEFINITION"
	| "UNSUPPORTED_POLICY_DEFINITION"
	| "UNSUPPORTED_ROLE_DEFINITION"
	| "NON_DOMAIN_ACL"
	| "NON_DOMAIN_RBAC"
	| "EFFECT_ALLOW_OVERRIDE"
	| "EFFECT_DENY_ONLY"
	| "EFFECT_PRIORITY"
	| "CONSTRAINT_DEFINITION"
	| "MATCHER_ATTRIBUTE"
	| "MATCHER_COMPARISON"
	| "MATCHER_RULE_EXPRESSION"
	| "MATCHER_PATTERN_FUNCTION"
	| "MATCHER_CUSTOM_FUNCTION"
	| "UNRECOGNIZED_MATCHER"
	| "EMPTY_POLICY"
	| "UNPREFIXED_IDENTITY"
	| "AMBIGUOUS_IDENTITY"
	| "OVERLAPPING_IDENTITY"
	| "DIRECT_USER_GRANT"
	| "ROLE_CYCLE"
	| "ROLE_DEPTH_EXCEEDED"
	| "DUPLICATE_ROW"
	| "CONFLICTING_ROWS";

/**
 * What each finding code means and what to review. The text is fixed for each code, so it never
 * repeats anything from the analyzed files.
 */
export const CASBIN_FINDING_GUIDANCE: Readonly<Record<CasbinFindingCode, string>> = Object.freeze({
	MODEL_TOO_LARGE: "The model is larger than 65,536 UTF-8 bytes.",
	POLICY_TOO_LARGE: "The policy is larger than 1,048,576 UTF-8 bytes.",
	LINE_TOO_LONG: "A line is longer than 4,096 UTF-8 bytes.",
	ROW_LIMIT_EXCEEDED: "The policy has more than 10,000 rows.",
	WORK_LIMIT_EXCEEDED: "The analysis needs more than 100,000 steps.",
	INVALID_UNICODE: "The text has an unpaired surrogate, so it is not valid Unicode.",
	CONTROL_CHARACTER: "The text has a NUL or another control character.",
	UNSUPPORTED_WHITESPACE:
		"The text has a byte-order mark, a non-ASCII space or a Unicode line separator.",
	MALFORMED_MODEL: "A model line is not a section header or a complete definition.",
	UNKNOWN_SECTION: "The analyzer does not know this model section.",
	DUPLICATE_SECTION: "A model section appears more than once.",
	UNKNOWN_DEFINITION: "A definition has a name its section does not use.",
	DUPLICATE_DEFINITION: "A definition appears more than once.",
	MISSING_DEFINITION: "The model has no r, p, e or m definition in its section.",
	UNKNOWN_EFFECT:
		"The policy effect is not one the analyzer knows, or it is the profile's with other spacing.",
	MALFORMED_MATCHER: "The matcher has a token the analyzer does not read, or unbalanced brackets.",
	MALFORMED_ROW: "A policy row has misplaced or unterminated quotes.",
	AMBIGUOUS_FIELD:
		"A field has unbalanced parentheses, a double quote in its value, or quoted outer spaces.",
	EMPTY_FIELD: "A policy row has an empty field.",
	UNKNOWN_RECORD_TYPE:
		"A row's record type has no definition in the model, or one with condition parameters.",
	ROW_ARITY: "A row has more or fewer fields than its definition.",
	UNKNOWN_ROW_EFFECT: "A row's effect is neither allow nor deny.",
	INLINE_COMMENT: "A model line has a comment marker after other text. Move the comment.",
	MULTIPLE_DEFINITIONS: "The section has a numbered definition. Review each one separately.",
	UNSUPPORTED_REQUEST_DEFINITION: "The request definition is not r = sub, dom, obj, act.",
	UNSUPPORTED_POLICY_DEFINITION: "The policy definition is not p = sub, dom, obj, act, eft.",
	UNSUPPORTED_ROLE_DEFINITION: "The role definition is not g = _, _, _.",
	NON_DOMAIN_ACL:
		"The model is an access list without domains. Choose the parent resource and roles by hand.",
	NON_DOMAIN_RBAC:
		"The model has roles without domains. Choose the parent resource of each role by hand.",
	EFFECT_ALLOW_OVERRIDE:
		"One matching allow is enough under this effect. In Rolebook a matching deny wins.",
	EFFECT_DENY_ONLY:
		"This effect permits a request that no deny matches. Rolebook needs a matching allow.",
	EFFECT_PRIORITY:
		"This effect decides by priority. Rolebook has no priorities, and a matching deny wins.",
	CONSTRAINT_DEFINITION:
		"The model has role or field constraints. Decide where your application enforces them.",
	MATCHER_ATTRIBUTE:
		"The matcher reads nested attributes. Review them as conditions on trusted attributes.",
	MATCHER_COMPARISON:
		"The matcher compares with a literal or an operator other than ==. Review each condition.",
	MATCHER_RULE_EXPRESSION:
		"The matcher takes rule expressions from policy fields. Review each expression by hand.",
	MATCHER_PATTERN_FUNCTION:
		"The matcher calls a pattern function. Establish the exact resources it covers.",
	MATCHER_CUSTOM_FUNCTION:
		"The matcher calls a function the model does not define. Review what it decides.",
	UNRECOGNIZED_MATCHER: "The matcher is not one of the forms the analyzer recognizes.",
	EMPTY_POLICY: "The policy has no p rows, so there is nothing to migrate. Check the export.",
	UNPREFIXED_IDENTITY: "A subject or role does not start with user: or role:.",
	AMBIGUOUS_IDENTITY:
		"An identity has an empty name, a differently cased prefix, a second prefix or outer spaces.",
	OVERLAPPING_IDENTITY: "A user: identity is used as a role.",
	DIRECT_USER_GRANT: "A p row names a user instead of a role. Choose a role for this permission.",
	ROLE_CYCLE: "A role link closes a cycle in its domain.",
	ROLE_DEPTH_EXCEEDED: "A chain of role links in one domain is longer than 10.",
	DUPLICATE_ROW: "A row repeats an earlier row.",
	CONFLICTING_ROWS: "Two rows allow and deny the same subject the same permission.",
});

/** The codes for input that needs a person's review. Every other code refuses the input. */
const REVIEW: ReadonlySet<CasbinFindingCode> = new Set<CasbinFindingCode>([
	"INLINE_COMMENT",
	"MULTIPLE_DEFINITIONS",
	"UNSUPPORTED_REQUEST_DEFINITION",
	"UNSUPPORTED_POLICY_DEFINITION",
	"UNSUPPORTED_ROLE_DEFINITION",
	"NON_DOMAIN_ACL",
	"NON_DOMAIN_RBAC",
	"EFFECT_ALLOW_OVERRIDE",
	"EFFECT_DENY_ONLY",
	"EFFECT_PRIORITY",
	"CONSTRAINT_DEFINITION",
	"MATCHER_ATTRIBUTE",
	"MATCHER_COMPARISON",
	"MATCHER_RULE_EXPRESSION",
	"MATCHER_PATTERN_FUNCTION",
	"MATCHER_CUSTOM_FUNCTION",
	"UNRECOGNIZED_MATCHER",
	"EMPTY_POLICY",
	"UNPREFIXED_IDENTITY",
	"AMBIGUOUS_IDENTITY",
	"OVERLAPPING_IDENTITY",
	"DIRECT_USER_GRANT",
	"ROLE_CYCLE",
	"ROLE_DEPTH_EXCEEDED",
	"DUPLICATE_ROW",
	"CONFLICTING_ROWS",
]);

/** The input a finding is about. */
export type CasbinSource = "model" | "policy";

/** One finding. It names a code and a place, and never repeats text from the analyzed files. */
export interface CasbinFinding {
	readonly code: CasbinFindingCode;
	readonly severity: "review_required" | "refused";
	readonly source: CasbinSource;
	/** The 1-based line, when the finding is about one line. */
	readonly line?: number;
}

/** The outcome of an analysis. */
export type CasbinStatus = "recognized" | "review_required" | "refused";

/** The shape of the model's definitions and matcher. The policy effect is judged by findings. */
export type CasbinProfile = "domain_rbac" | "rbac" | "acl" | "abac" | "unrecognized";

/** Totals over the policy. All are 0 when a bound or an unreadable character stopped the analysis. */
export interface CasbinCounts {
	/** Lines that are neither blank nor a comment. */
	readonly rows: number;
	/** Distinct well-formed `p` rows, numbered types such as `p2` included. */
	readonly policyRows: number;
	/** Distinct well-formed `g` rows, numbered types included. */
	readonly roleLinks: number;
	readonly allowRows: number;
	readonly denyRows: number;
	/** Distinct `user:` identities. */
	readonly users: number;
	/** Distinct `role:` identities. */
	readonly roles: number;
	readonly domains: number;
	readonly objects: number;
	readonly actions: number;
	/** The longest chain of role links in one domain, a user's own link included, cycles left out. */
	readonly maxRoleDepth: number;
}

/** What `analyzeCasbin` returns. The report and everything in it is frozen. */
export interface CasbinReport {
	readonly version: 1;
	readonly status: CasbinStatus;
	readonly profile: CasbinProfile;
	/**
	 * `sha256:` and the hex digest of the model's UTF-8 bytes. For a model over
	 * `CASBIN_LIMITS.modelBytes` it covers only the whole characters within that limit, so two
	 * oversized models that start the same share a digest, and it does not identify the file.
	 */
	readonly modelDigest: string;
	/** The same for the policy, with `CASBIN_LIMITS.policyBytes` as the limit. */
	readonly policyDigest: string;
	readonly counts: CasbinCounts;
	readonly findings: readonly CasbinFinding[];
	/** True when there were more than 128 findings. The status is then always `refused`. */
	readonly truncated: boolean;
	readonly note: string;
}

/** The note every report carries. */
export const CASBIN_REPORT_NOTE: string =
	"This report never authorizes a cutover. A recognized model still needs a reviewed policy and assignments, and a shadow comparison, before you switch enforcement.";

/** Collects findings up to the bound, and remembers whether any of them refuses the input. */
export class Findings {
	readonly list: CasbinFinding[];
	truncated: boolean;
	#refused: boolean;

	constructor() {
		this.list = [];
		this.truncated = false;
		this.#refused = false;
	}

	add(code: CasbinFindingCode, source: CasbinSource, line?: number): void {
		const severity = REVIEW.has(code) ? "review_required" : "refused";
		if (severity === "refused") this.#refused = true;
		if (this.list.length === CASBIN_LIMITS.findings) {
			this.truncated = true;
			return;
		}
		this.list.push(
			Object.freeze({ code, severity, source, ...(line === undefined ? {} : { line }) }),
		);
	}

	get status(): CasbinStatus {
		if (this.#refused || this.truncated) return "refused";
		return this.list.length > 0 ? "review_required" : "recognized";
	}
}
