import type { FactSchema, FactType } from "../authoring.js";
import type { Subject, TrustedResource } from "../types.js";
import {
	createCollector,
	type DiagnosticResult,
	pointer,
	structuralFailure,
} from "./authoring-diagnostics.js";
import {
	IMPLICIT_FACTS,
	isFactSchemaHandle,
	isValidIsoDate,
	resolveEffectiveFacts,
} from "./authoring-schema.js";
import {
	hasOwn,
	type Plain,
	plain,
	policyName,
	shallowDataRecord,
	snapshot,
	snapshotFactEnvelope,
	subjectShape,
	trustedResourceShape,
} from "./input.js";

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(["subject", "resource", "action", "context"]);

interface FactRoots {
	readonly subject: Plain;
	readonly resource: Plain;
	readonly context?: Readonly<Plain>;
}

interface CapturedFacts {
	readonly roots: FactRoots;
	readonly resourceType: string;
	readonly action?: string;
}

/**
 * Capture the envelope once and validate it with Core's own snapshot and shape validators, in
 * Core's order. Any fault, including a Proxy trap that throws, returns `undefined`. The roots are
 * built as Core's fact reader builds them: the reserved identity is spread after the attribute
 * bag, so an attribute named `type` or `id` can never shadow it. An `action`, when not `undefined`,
 * must be a concrete policy name.
 */
function captureFacts(input: unknown): CapturedFacts | undefined {
	try {
		const envelope = shallowDataRecord(input);
		if (
			!Object.keys(envelope).every((key) => ENVELOPE_KEYS.has(key)) ||
			!hasOwn(envelope, "subject") ||
			!hasOwn(envelope, "resource")
		)
			return undefined;
		const action = hasOwn(envelope, "action") ? envelope.action : undefined;
		if (action !== undefined && !policyName(action)) return undefined;
		const subject = snapshotFactEnvelope(envelope.subject) as Subject;
		if (!subjectShape(subject)) return undefined;
		const resource = snapshotFactEnvelope(envelope.resource) as TrustedResource;
		if (!trustedResourceShape(resource)) return undefined;
		let context: Readonly<Plain> | undefined;
		if (envelope.context !== undefined) {
			context = snapshot(envelope.context) as Readonly<Plain>;
			if (!plain(context)) return undefined;
		}
		const roots = {
			subject: { ...subject.attributes, type: subject.type, id: subject.id },
			resource: { ...resource.attributes, type: resource.ref.type, id: resource.ref.id },
		};
		return {
			roots: context === undefined ? roots : { ...roots, context },
			resourceType: resource.ref.type,
			...(action === undefined ? {} : { action }),
		};
	} catch {
		return undefined;
	}
}

/** Core's own-property traversal: only a plain object is ever traversed. */
function read(root: unknown, segments: readonly string[]): { readonly value: unknown } | undefined {
	let current = root;
	for (const segment of segments) {
		if (!plain(current) || !hasOwn(current, segment)) return undefined;
		current = current[segment];
	}
	return { value: current };
}

function matchesElement(value: unknown, type: string): boolean {
	switch (type) {
		case "json":
			return true;
		case "null":
			return value === null;
		case "object":
			return plain(value);
		case "integer":
			return typeof value === "number" && Number.isSafeInteger(value);
		case "iso-date":
			return typeof value === "string" && isValidIsoDate(value);
		default:
			return typeof value === type;
	}
}

function matches(value: unknown, type: FactType): boolean {
	if (typeof type === "string") return matchesElement(value, type);
	return Array.isArray(value) && value.every((element) => matchesElement(element, type.array));
}

/**
 * Validate already-captured fact roots against the facts in scope for one resource type and, when
 * given, one concrete action, whether or not a rule reads them. The roots are only read: a caller
 * must have snapshotted them and written the reserved identity last. A passing result is never a
 * grant.
 */
export function validateCaptured(
	schema: FactSchema,
	roots: FactRoots,
	resourceType: string,
	action?: string,
): DiagnosticResult {
	const collector = createCollector();
	const effective = resolveEffectiveFacts(schema, resourceType, action);
	for (const [path, declaration] of effective) {
		// The reserved identities are validated structurally when the roots are captured.
		if (IMPLICIT_FACTS.has(path)) continue;
		const [root, ...segments] = path.split(".") as [keyof FactRoots, ...string[]];
		const found = hasOwn(roots, root) ? read(roots[root], segments) : undefined;
		const at = pointer([root, ...segments]);
		if (found === undefined) {
			if (declaration.required) collector.add("MISSING_REQUIRED_FACT", at);
		} else if (!declaration.types.some((type) => matches(found.value, type)))
			collector.add("FACT_TYPE_MISMATCH", at);
	}
	return collector.result();
}

/**
 * Validate copied facts against a schema handle. This performs no authorization and proves neither
 * freshness nor provenance; a passing result is never a grant.
 */
export function validate(schema: unknown, input: unknown): DiagnosticResult {
	if (!isFactSchemaHandle(schema)) return structuralFailure("INVALID_SCHEMA");
	const captured = captureFacts(input);
	if (captured === undefined) return structuralFailure("INVALID_FACTS");
	return validateCaptured(schema, captured.roots, captured.resourceType, captured.action);
}
