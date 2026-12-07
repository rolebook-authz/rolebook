import { createHash } from "node:crypto";
import type {
	BindInput,
	canonicalPolicyJson,
	CheckRequest,
	createAuthorizer,
	DecisionCode,
	PolicyError,
	RolebookPolicy,
} from "@rolebook/core";
import {
	type ContractDecodeResult,
	type ContractEnvelope,
	decodeContractBytes,
	isJsonObject,
	type JsonObject,
	type WireRejectionClass,
} from "./decoder.js";

/**
 * ROLEBOOK-72 test-only evaluation of decoded contract envelopes through Core's public API (W13,
 * W14). Core is injected so the mutation harness can evaluate an isolated, edited copy of `src/`.
 * Core remains the only authorization evaluator; nothing here decides a request.
 */
export interface DecisionCoreApi {
	readonly createAuthorizer: typeof createAuthorizer;
	readonly canonicalPolicyJson: typeof canonicalPolicyJson;
	readonly PolicyError: typeof PolicyError;
}

export const CONTRACT_FEATURES = ["decision", "matched", "canonical"] as const;
export type ContractFeature = (typeof CONTRACT_FEATURES)[number];

export const DECISION_CODE_ALLOWED: Readonly<Record<DecisionCode, boolean>> = Object.freeze({
	ALLOWED: true,
	INVALID_REQUEST: false,
	INVALID_SUBJECT: false,
	INVALID_ASSIGNMENT: false,
	UNKNOWN_ROLE: false,
	RESOURCE_MISMATCH: false,
	EXPLICIT_DENY: false,
	NOT_GRANTED: false,
});

export interface MatchedProjection {
	readonly effect: "allow" | "deny";
	readonly role: string;
	readonly permission: string;
	readonly via?: { readonly type: string; readonly id: string };
}

export type ContractOutcome =
	| { readonly outcome: "wire_rejected"; readonly class: WireRejectionClass }
	| { readonly outcome: "policy_rejected" }
	| {
			readonly outcome: "decision";
			readonly allowed: boolean;
			readonly code: DecisionCode;
			readonly matched: MatchedProjection | null;
	  }
	| { readonly outcome: "canonical"; readonly json: string; readonly sha256: string };

/**
 * W19: a fault of the evaluation itself. It is never an accepted input outcome: an internal-error
 * notification, an unexpected throw, or a malformed decision fails the run.
 */
export class ContractHarnessError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ContractHarnessError";
	}
}

export function sha256Hex(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function describeError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function rejectPolicy(core: DecisionCoreApi, error: unknown): ContractOutcome {
	// W15: only Core's ordinary policy validation error is a policy rejection. Its code and message
	// are deliberately not projected.
	if (error instanceof core.PolicyError) return { outcome: "policy_rejected" };
	throw new ContractHarnessError(`Core threw a non-policy error: ${describeError(error)}`);
}

/** Copy the request's own members and add `resource` as an own data property, never via [[Set]]. */
export function requestWithResource(request: JsonObject, resource: JsonObject): JsonObject {
	const result: JsonObject = {};
	for (const key of Object.keys(request)) {
		Object.defineProperty(result, key, {
			value: request[key],
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	Object.defineProperty(result, "resource", {
		value: resource,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	return result;
}

function projectMatched(value: unknown): MatchedProjection | null {
	if (value === undefined) return null;
	if (
		!isJsonObject(value) ||
		(value.effect !== "allow" && value.effect !== "deny") ||
		typeof value.role !== "string" ||
		typeof value.permission !== "string"
	)
		throw new ContractHarnessError("Core returned a malformed matched rule");
	const base = { effect: value.effect, role: value.role, permission: value.permission } as const;
	const via = value.via;
	if (via === undefined) return base;
	if (!isJsonObject(via) || typeof via.type !== "string" || typeof via.id !== "string")
		throw new ContractHarnessError("Core returned a malformed matched principal");
	return { ...base, via: { type: via.type, id: via.id } };
}

export function projectDecision(value: unknown): ContractOutcome {
	if (!isJsonObject(value) || typeof value.allowed !== "boolean")
		throw new ContractHarnessError("Core returned a malformed decision");
	const code = value.code;
	if (
		typeof code !== "string" ||
		!Object.hasOwn(DECISION_CODE_ALLOWED, code) ||
		DECISION_CODE_ALLOWED[code as DecisionCode] !== value.allowed
	)
		throw new ContractHarnessError("Core returned an invalid allowed/code pair");
	return {
		outcome: "decision",
		allowed: value.allowed,
		code: code as DecisionCode,
		matched: projectMatched(value.matched),
	};
}

function evaluateCheck(
	core: DecisionCoreApi,
	envelope: Extract<ContractEnvelope, { kind: "check" }>,
): ContractOutcome {
	const faults: unknown[] = [];
	let authorizer: ReturnType<DecisionCoreApi["createAuthorizer"]>;
	try {
		authorizer = core.createAuthorizer(envelope.policy as unknown as RolebookPolicy, {
			onInternalError: (error) => {
				faults.push(error);
			},
		});
	} catch (error) {
		return rejectPolicy(core, error);
	}
	let decision: unknown;
	try {
		decision = authorizer
			.bind(envelope.binding as unknown as BindInput)
			.check(requestWithResource(envelope.request, envelope.resource) as unknown as CheckRequest);
	} catch (error) {
		throw new ContractHarnessError(`Core threw during bind/check: ${describeError(error)}`);
	}
	if (faults.length > 0)
		throw new ContractHarnessError(`Core reported an internal error: ${describeError(faults[0])}`);
	return projectDecision(decision);
}

function evaluateCanonical(core: DecisionCoreApi, policy: JsonObject): ContractOutcome {
	let json: unknown;
	try {
		json = core.canonicalPolicyJson(policy as unknown as RolebookPolicy);
	} catch (error) {
		return rejectPolicy(core, error);
	}
	if (typeof json !== "string" || !json.isWellFormed())
		throw new ContractHarnessError("Core returned malformed canonical output");
	return { outcome: "canonical", json, sha256: sha256Hex(json) };
}

/** Decode under W, then let Core decide. A W refusal never reaches Core (W12). */
export function evaluateContractBytes(
	core: DecisionCoreApi,
	bytes: Uint8Array,
	decode: (bytes: Uint8Array) => ContractDecodeResult = decodeContractBytes,
): ContractOutcome {
	const decoded = decode(bytes);
	if (!decoded.ok) return { outcome: "wire_rejected", class: decoded.rejection };
	const envelope = decoded.envelope;
	if (envelope.kind === "policy") return evaluateCanonical(core, envelope.policy);
	return evaluateCheck(core, envelope);
}
