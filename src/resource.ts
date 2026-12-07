import { snapshot, trustedResourceShape } from "./internal/input.js";
import type { ResourceRef, TrustedResource } from "./types.js";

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
	const resource = snapshot({ ref, ancestors, attributes });
	if (!trustedResourceShape(resource))
		throw new Error(
			"trustedResource() requires a bounded resource reference, ancestry, and plain attributes",
		);
	return resource;
}
