import { isCommandOperation, OPERATION_KEYS, type SharingOperation } from "./operations.js";
import { parseRfc3339 } from "./rfc3339.js";
import { copyWireData } from "./serialize.js";
import { matchesSchema, REQUEST_SCHEMA_NAMES } from "./validate.js";
import type { WireIssue } from "./wire.js";

export type DecodeResult =
	| { readonly ok: true; readonly input: Readonly<Record<string, unknown>> }
	| { readonly ok: false; readonly issues: readonly WireIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

/**
 * Revive `expiresAt` and `membershipExpiresAt` when they are RFC 3339 strings. Every other value,
 * including `null`, stays as it arrived. A non-object command is returned unchanged. Built with
 * `Object.fromEntries` so an own `__proto__` key stays a data property.
 */
export function reviveCommandDates(command: unknown): unknown {
	if (!isPlainObject(command)) return command;
	return Object.fromEntries(
		Object.entries(command).map(([key, value]) => {
			if (key !== "expiresAt" && key !== "membershipExpiresAt") return [key, value];
			if (typeof value !== "string") return [key, value];
			const revived = parseRfc3339(value);
			return [key, revived ?? value];
		}),
	);
}

export function decodeRequestBody(operation: SharingOperation, body: unknown): DecodeResult {
	if (operation.startsWith("sharing.delegated.")) {
		try {
			body = copyWireData(body);
		} catch {
			return { ok: false, issues: [{ path: "", message: "must be plain JSON data" }] };
		}
	}
	if (
		!isPlainObject(body) ||
		(operation.startsWith("sharing.delegated.") &&
			!matchesSchema(REQUEST_SCHEMA_NAMES[operation], body))
	) {
		return Object.freeze({
			ok: false,
			issues: Object.freeze([Object.freeze({ path: "", message: "must be a JSON object" })]),
		});
	}
	const entries: [string, unknown][] = [];
	for (const key of OPERATION_KEYS[operation]) {
		if (!Object.hasOwn(body, key)) continue;
		const value =
			isCommandOperation(operation) && key === "command"
				? reviveCommandDates(body[key])
				: body[key];
		entries.push([key, value]);
	}
	return Object.freeze({
		ok: true,
		input: Object.freeze(Object.fromEntries(entries)),
	});
}
