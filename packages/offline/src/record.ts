// Captured at load, matching the P1 limits guard: a data descriptor is recognized by its own
// `value` member, so an inherited `Object.prototype.value` cannot make an accessor look like data.
const hasOwn = Object.hasOwn;

/**
 * Reads a closed set of own data properties into a fresh object without invoking accessors. An
 * accessor, an unknown or symbol key, a missing required key, a non-object, or a throwing Proxy
 * trap is `undefined`. Values are read exactly once, so a later mutation of the source changes
 * nothing that was validated.
 */
export function readRecord(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> | undefined {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key)))
				return undefined;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (descriptor === undefined || !hasOwn(descriptor, "value")) return undefined;
			out[key] = descriptor.value;
		}
		for (const key of required) if (!hasOwn(out, key)) return undefined;
		return out;
	} catch {
		return undefined;
	}
}
