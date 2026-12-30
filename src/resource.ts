import { snapshotFactEnvelope, trustedResourceShape } from "./internal/input.js";
import type { ResourceRef, TrustedResource } from "./types.js";

/**
 * Every object `trustedResource()` has returned. Each is a deeply frozen copy `snapshot()` made, down
 * to its references, ancestors and attribute values, and it passed the shape check. Nobody can change
 * it afterwards, and a proxy or a copy of one is a different object, so membership proves that taking
 * and checking another copy could only repeat the same result.
 */
const trusted = new WeakSet<object>();

/** @internal Whether `trustedResource()` returned exactly this object. Invokes no caller code. */
export function isTrustedResource(value: unknown): value is TrustedResource {
	return typeof value === "object" && value !== null && trusted.has(value);
}

/**
 * Create a deeply canonical immutable caller-attested resource snapshot. This constructor records
 * no database provenance: callers must load the reference, attributes, and complete ancestry
 * authoritatively.
 */
export function trustedResource(
	ref: ResourceRef,
	ancestors: readonly ResourceRef[] = [],
	attributes: Readonly<Record<string, unknown>> = {},
): TrustedResource {
	const resource = snapshotFactEnvelope({ ref, ancestors, attributes });
	if (!trustedResourceShape(resource))
		throw new Error(
			"trustedResource() requires a bounded resource reference, ancestry, and plain attributes",
		);
	trusted.add(resource);
	return resource;
}
