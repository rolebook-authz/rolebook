import type {
	TypedAllowedScopesResult,
	TypedAuthorizer,
	TypedExplanation,
	TypedPointResult,
	TypedRefusal,
} from "../../typed.js";
import type { DecisionExplanation } from "../../types.js";
import { shallowDataRecord } from "../input.js";
import type { CompiledPolicy } from "../policy.js";
import { bindTyped } from "../runtime.js";
import { CONSTRUCTS } from "./capture.js";

const INVALID_FACTS: TypedRefusal = Object.freeze({
	kind: "refused",
	code: "FACTS_INVALID",
	reason: "INVALID_DATA",
});
const INTERNAL_ERROR: TypedRefusal = Object.freeze({ kind: "refused", code: "INTERNAL_ERROR" });

type Binding = ReturnType<typeof bindTyped>;
type FactsCheck = Parameters<typeof bindTyped>[3];

/** The one place a fault is caught. It becomes neither a decision nor an empty set of scopes. */
function refuseFaults<T>(answer: () => T | undefined): T | TypedRefusal {
	try {
		return answer() ?? INVALID_FACTS;
	} catch {
		return INTERNAL_ERROR;
	}
}

/**
 * `check`, `explain` and `allowedScopes`. `capture` reads the caller's request once, and `binding`
 * supplies what it is answered against.
 */
function questions(
	capture: (request: unknown) => unknown,
	binding: (request: unknown, entry: "point" | "scopes") => Binding,
) {
	return {
		check: (request: unknown): TypedPointResult => {
			const captured = capture(request);
			return refuseFaults(() => {
				const answer = binding(captured, "point").point(captured);
				return (
					answer && Object.freeze({ kind: "decision", decision: answer.decision, output: null })
				);
			});
		},
		explain: (request: unknown, options?: unknown): TypedExplanation => {
			const captured = capture(request);
			return refuseFaults(() => {
				const answer = binding(captured, "point").point(captured, { options });
				if (answer === undefined) return undefined;
				// Members are picked by name: what Core adds to an explanation later is not passed on.
				const { trace, traceTruncated, optionsRejected } =
					answer.explanation as DecisionExplanation;
				return Object.freeze({
					kind: "decision",
					decision: answer.decision,
					output: null,
					trace,
					traceTruncated,
					...(optionsRejected && { optionsRejected }),
				});
			});
		},
		allowedScopes: (request: unknown): TypedAllowedScopesResult => {
			const captured = capture(request);
			return refuseFaults(() => binding(captured, "scopes").scopes(captured));
		},
	};
}

/** One read of a caller's envelope. Core answers for a malformed one as it does for any policy. */
function captureEnvelope(request: unknown): unknown {
	try {
		return shallowDataRecord(request);
	} catch {
		return undefined;
	}
}

/** The public handle over a compiled typed policy and the check of its declared facts. */
export function createHandle(compiled: CompiledPolicy, validFacts: FactsCheck): TypedAuthorizer {
	return Object.freeze({
		...questions(captureEnvelope, (captured, entry) =>
			bindTyped(compiled, captured, entry, validFacts),
		),
		bind: (input: unknown) => {
			const bound = bindTyped(compiled, input, "bound", validFacts);
			return Object.freeze(
				questions(
					(request) => request,
					() => bound,
				),
			);
		},
		constructs: CONSTRUCTS,
	});
}
