import type { RolebookPolicy } from "../types.js";
import { plain } from "./input.js";
import { compilePolicy } from "./policy.js";

/**
 * The §5.1 writer applied to an already validated, JSON-like value (null, boolean, finite
 * number, string, dense array, plain object). Throws TypeError for anything else, including
 * `undefined`, non-finite numbers, functions and non-plain objects; never calls `toJSON`.
 */
export function canonicalValueJson(value: unknown): string {
	return writeValue(value, new Set());
}

/**
 * The deterministic serialization of a policy's meaning: the compiled, frozen policy with
 * `version` removed, every object's keys sorted by UTF-16 code unit, arrays in their order, no
 * whitespace. Throws the same `Error` as `definePolicy()` for an invalid policy.
 */
export function canonicalPolicyJson(policy: RolebookPolicy): string {
	const compiled = compilePolicy(policy);
	return writeValue(
		{ resources: compiled.policy.resources, roles: compiled.policy.roles },
		new Set(),
	);
}

function writeValue(value: unknown, seen: Set<object>): string {
	if (value === null || typeof value === "boolean") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("canonical value must be a finite number");
		return JSON.stringify(value);
	}
	if (typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return writeArray(value, seen);
	if (typeof value === "object") {
		if (!plain(value)) throw new TypeError("canonical value must be a plain object");
		return writeObject(value, seen);
	}
	throw new TypeError("canonical value is not JSON");
}

function enter(value: object, seen: Set<object>): void {
	if (seen.has(value)) throw new TypeError("canonical value contains a cycle");
	seen.add(value);
}

function writeArray(value: unknown[], seen: Set<object>): string {
	enter(value, seen);
	try {
		const items: string[] = [];
		for (let index = 0; index < value.length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !Object.hasOwn(descriptor, "value"))
				throw new TypeError("canonical value must be a dense array");
			items.push(writeValue(descriptor.value, seen));
		}
		return `[${items.join(",")}]`;
	} finally {
		seen.delete(value);
	}
}

function writeObject(value: object, seen: Set<object>): string {
	enter(value, seen);
	try {
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const parts: string[] = [];
		for (const key of Object.keys(value).sort()) {
			const descriptor = descriptors[key];
			if (!descriptor || !Object.hasOwn(descriptor, "value"))
				throw new TypeError("canonical value must not use accessors");
			parts.push(`${JSON.stringify(key)}:${writeValue(descriptor.value, seen)}`);
		}
		return `{${parts.join(",")}}`;
	} finally {
		seen.delete(value);
	}
}
