import { parseP1 } from "@rolebook/scalars-p1";
import { DOCUMENT_BYTES, DOCUMENT_LIMITS } from "./constants.js";
import type { ParsedCheck } from "./envelope.js";
import {
	closedKeys,
	copyBytes,
	isObject,
	ownDataRecord,
	printableAscii,
	refValue,
	sameRef,
	type P1Object,
} from "./grammar.js";
import type { DeploymentRecord } from "./registry.js";

export type ProviderResult =
	| { readonly kind: "complete"; readonly bytes: Uint8Array }
	| { readonly kind: "not_found" }
	| { readonly kind: "unavailable" }
	| { readonly kind: "invalid" };

/**
 * Reads a provider's return value without invoking accessors. Anything other than the three
 * closed shapes, or `complete` bytes that are not a genuine Uint8Array within the document cap,
 * is `invalid`. `complete` bytes are copied here, before any validation.
 */
export function readProviderResult(value: unknown): ProviderResult {
	const record = ownDataRecord(value);
	if (record === undefined) return { kind: "invalid" };
	const kind = record["kind"];
	const keys = Object.keys(record);
	if ((kind === "not_found" || kind === "unavailable") && keys.length === 1) return { kind };
	if (kind === "complete" && keys.length === 2 && Object.hasOwn(record, "bytes")) {
		const bytes = copyBytes(record["bytes"], DOCUMENT_BYTES);
		if (bytes instanceof Uint8Array) return { kind: "complete", bytes };
	}
	return { kind: "invalid" };
}

export interface AdmittedDocument {
	readonly observedAtMs: number;
	readonly binding: P1Object;
	readonly resource: P1Object;
}

const DOCUMENT_KEYS = [
	"authorityProfileId",
	"scopeId",
	"modelId",
	"policyGeneration",
	"policyDigest",
	"observedAtMs",
	"sourceRevision",
	"complete",
	"binding",
	"resource",
];

/**
 * Admits one authority document: P1 bytes under the document budgets, the closed document shape,
 * every pinned field equal to the server's capture, `binding.subject` equal to the requested
 * subject, and `resource.ref` equal to the requested resource. Deeper binding and resource content
 * is left to Core, whose refusal is also `authority_invalid`. Undefined means invalid.
 */
export function admitDocument(
	bytes: Uint8Array,
	deployment: DeploymentRecord,
	check: ParsedCheck,
): AdmittedDocument | undefined {
	const parsed = parseP1(bytes, DOCUMENT_LIMITS);
	if (!parsed.ok) return undefined;
	const document = parsed.value;
	if (!isObject(document) || !closedKeys(document, DOCUMENT_KEYS)) return undefined;
	if (
		document["authorityProfileId"] !== deployment.authorityProfileId ||
		document["scopeId"] !== deployment.scopeId ||
		document["modelId"] !== deployment.modelId ||
		document["policyGeneration"] !== deployment.policyGeneration ||
		document["policyDigest"] !== deployment.digest ||
		document["complete"] !== true ||
		!printableAscii(document["sourceRevision"])
	)
		return undefined;
	const observedAtMs = document["observedAtMs"];
	if (typeof observedAtMs !== "number" || !Number.isSafeInteger(observedAtMs) || observedAtMs < 0)
		return undefined;
	// -0 is a safe integer; it is still the instant zero.
	const observed = observedAtMs === 0 ? 0 : observedAtMs;

	const binding = document["binding"];
	if (
		!isObject(binding) ||
		!closedKeys(binding, ["subject", "assignments"], ["principals", "context"])
	)
		return undefined;
	const subject = binding["subject"];
	if (!isObject(subject) || !closedKeys(subject, ["type", "id"], ["attributes"])) return undefined;
	if (subject["type"] !== check.subject.type || subject["id"] !== check.subject.id)
		return undefined;
	if (!Array.isArray(binding["assignments"])) return undefined;
	if (Object.hasOwn(binding, "principals") && !Array.isArray(binding["principals"]))
		return undefined;
	if (Object.hasOwn(binding, "context") && !isObject(binding["context"])) return undefined;
	if (Object.hasOwn(subject, "attributes") && !isObject(subject["attributes"])) return undefined;

	const resource = document["resource"];
	if (!isObject(resource) || !closedKeys(resource, ["ref", "ancestors", "attributes"]))
		return undefined;
	const ref = resource["ref"];
	if (!refValue(ref) || !sameRef(ref, check.resource)) return undefined;
	if (!Array.isArray(resource["ancestors"]) || !isObject(resource["attributes"])) return undefined;
	return { observedAtMs: observed, binding, resource };
}

/** observedAt must not be in the future and must be within the deployment's maximum age. */
export function fresh(observedAtMs: number, nowMs: number, maxFactAgeMs: number): boolean {
	return observedAtMs <= nowMs && nowMs - observedAtMs <= maxFactAgeMs;
}
