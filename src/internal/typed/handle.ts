import { projectLeaves, recordLeaves, STRUCTURAL } from "../../projection.js";
import type {
	TypedAllowedScopesResult,
	TypedAuthorizer,
	TypedExplanation,
	TypedPointResult,
	TypedProjection,
	TypedRefusal,
} from "../../typed.js";
import type { DecisionExplanation } from "../../types.js";
import { formatPath, shallowDataRecord, snapshot, snapshotErrorPath } from "../input.js";
import type { CompiledPolicy } from "../policy.js";
import { bindTyped } from "../runtime.js";
import { CONSTRUCTS } from "./capture.js";

const INVALID_FACTS: TypedRefusal = Object.freeze({
	kind: "refused",
	code: "FACTS_INVALID",
	reason: "INVALID_DATA",
});
const INTERNAL_ERROR: TypedRefusal = Object.freeze({ kind: "refused", code: "INTERNAL_ERROR" });

const INVALID_RECORD: TypedProjection = Object.freeze({
	kind: "invalid",
	code: "INVALID_RECORD",
	reason: "The record cannot be projected.",
});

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

/** The result of `answer`, or `undefined` when it throws. */
function attempt<T>(answer: () => T): T | undefined {
	try {
		return answer();
	} catch {
		return undefined;
	}
}

/**
 * Check every leaf of `record` as a field of its own and copy the allowed ones. The first leaf that
 * is not decided by a rule ends the projection without data: `undefined` for refused facts.
 */
function projection(
	binding: Binding,
	request: Readonly<Record<string, unknown>> | undefined,
	record: unknown,
): TypedProjection | undefined {
	// One frozen copy serves every leaf. Core rejects a missing resource as it does a malformed one.
	let resource: unknown;
	let unsafe: readonly (string | number)[] | undefined;
	try {
		resource = snapshot(request?.resource);
	} catch (error) {
		unsafe = snapshotErrorPath(error);
	}
	const leaves = attempt(() => recordLeaves(record));
	const permitted = new Set<string>();
	// Without a leaf to ask about, the request is still judged: only a valid one projects nothing.
	for (const leaf of leaves?.size ? leaves.keys() : [undefined]) {
		// The leaves are the fields. A `field` in the request is malformed, and `null` never is one.
		const field = request?.field === undefined ? leaf : null;
		const decision = binding.point({ ...request, resource, field })?.decision;
		if (decision === undefined) return undefined;
		if (STRUCTURAL.has(decision.code)) {
			const code = decision.code as Extract<TypedProjection, { kind: "invalid" }>["code"];
			// Core saw no resource, so it could not name the unsafe value as `check` does.
			const reason =
				code === "RESOURCE_MISMATCH" && unsafe?.length
					? `${decision.reason.slice(0, -1)} (unsafe value at ${formatPath(unsafe)}).`
					: decision.reason;
			return Object.freeze({ kind: "invalid", code, reason });
		}
		if (decision.allowed && leaf !== undefined) permitted.add(leaf);
	}
	const projected = leaves && attempt(() => projectLeaves(leaves, permitted));
	if (projected === undefined) return INVALID_RECORD;
	const outputs: Record<string, null> = Object.create(null);
	for (const leaf of permitted) outputs[leaf] = null;
	return Object.freeze({ kind: "projection", projected, outputs: Object.freeze(outputs) });
}

/**
 * `check`, `explain`, `project` and `allowedScopes`. `capture` reads the caller's request once, and `binding`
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
		project: (request: unknown, record: unknown): TypedProjection => {
			// Each leaf asks with this one copy, so it is taken for a bound request too.
			const captured = captureEnvelope(request);
			return refuseFaults(() => projection(binding(captured, "point"), captured, record));
		},
		allowedScopes: (request: unknown): TypedAllowedScopesResult => {
			const captured = capture(request);
			return refuseFaults(() => binding(captured, "scopes").scopes(captured));
		},
	};
}

/** One read of a caller's envelope. Core answers for a malformed one as it does for any policy. */
function captureEnvelope(request: unknown): Readonly<Record<string, unknown>> | undefined {
	return attempt(() => shallowDataRecord(request));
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
