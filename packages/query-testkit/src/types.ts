import type { BindInput, RolebookPolicy, TrustedResource } from "@rolebook/core";

/**
 * The independent reference side of a comparison. `keys` enumerates every filtered row of the
 * fixture tenant in business order with a deterministic key tie-break, `load` is the point
 * endpoint's authoritative loader, and `authority` reads the complete policy, binding and
 * permission. None of them may call the candidate.
 */
export interface QueryOracle {
	authority(): Promise<{ policy: RolebookPolicy; binding: BindInput; permission: string }>;
	keys(): Promise<readonly string[]>;
	load(key: string): Promise<TrustedResource>;
}

export type QueryPage =
	| { readonly keys: readonly string[]; readonly state: "end"; readonly cursor: null }
	| {
			readonly keys: readonly string[];
			readonly state: "more" | "incomplete";
			readonly cursor: string;
	  };

/** The application's own list under test. */
export interface QueryCandidate {
	page(size: number, after: string | null): Promise<QueryPage>;
	count(): Promise<bigint>;
	pageWithTotal(size: number, after: string | null): Promise<{ page: QueryPage; total: bigint }>;
}

export type QueryFindingCode =
	| "UNEXPECTED_KEY"
	| "MISSING_KEY"
	| "DUPLICATE"
	| "ORDER"
	| "TOTAL"
	| "FALSE_SUCCESS"
	| "WRONG_FAILURE"
	| "UNEXPECTED_FAILURE"
	| "PAGE_SHAPE"
	| "CURSOR_PROGRESS"
	| "TRAVERSAL_LIMIT";

export interface QueryFinding {
	readonly code: QueryFindingCode;
	readonly operation: "page" | "count" | "pageWithTotal";
	readonly key?: string;
}

export interface QueryCase {
	readonly oracle: QueryOracle;
	readonly candidate: QueryCandidate;
	readonly size: number;
	readonly maxPages: number;
	readonly expectedRefusals?: Readonly<
		Partial<
			Record<
				"page" | "count" | "pageWithTotal",
				"BUDGET_EXCEEDED" | "PLAN_UNSUPPORTED" | "TRANSACTION_FAILED"
			>
		>
	>;
}

export interface QueryReport {
	readonly passed: boolean;
	readonly findings: readonly QueryFinding[];
}
