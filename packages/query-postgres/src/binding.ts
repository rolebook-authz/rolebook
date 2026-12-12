import { prepareAssignments, type BindInput } from "@rolebook/core";
import { fields, own } from "./descriptor.js";
import { ListError } from "./types.js";

function invalid(): never {
	throw new ListError("AUTHORITY_INVALID");
}

// Core still validates every key, primitive and shape. Preserve the exact data
// graph up to Core's per-root limits without dropping hidden slots or holes.
function capture(value: unknown, depth = 0, budget = { left: 1024 }): unknown {
	if (depth > 16 || --budget.left < 0) invalid();
	if (value === null || typeof value !== "object") return value;
	const keys = Reflect.ownKeys(value);
	const child = (k: string) => capture(own(value, k), depth + 1, budget);
	if (Array.isArray(value)) {
		if (value.length > 128 || keys.length !== value.length + 1) invalid();
		return Object.freeze(Array.from({ length: value.length }, (_, i) => child(String(i))));
	}
	const proto = Object.getPrototypeOf(value);
	if ((proto !== null && proto !== Object.prototype) || keys.length > 64) invalid();
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string") invalid();
		copy[key] = child(key);
	}
	return Object.freeze(copy);
}

export function stableBinding(input: BindInput) {
	fields(input, "subject", "assignments", "principals", "context");
	const assignments = prepareAssignments(own(input, "assignments"));
	if (!assignments) invalid();
	const result: Record<string, unknown> = Object.create(null);
	for (const name of Object.getOwnPropertyNames(input)) {
		const d = Object.getOwnPropertyDescriptor(input, name);
		if (!d?.enumerable || !Object.hasOwn(d, "value")) invalid();
		result[name] = name === "assignments" ? assignments : capture(d.value);
	}
	return Object.freeze(result) as unknown as BindInput;
}
