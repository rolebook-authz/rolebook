import { RolebookConfigurationError, type StackCapability } from "../capabilities.js";
import type { InvitationTokenProtector } from "../types.js";

/** Copy data-only descriptor trees. Functions are captured by reference. Never use on a branded handle. */
export function captureStackDescriptor<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	const array = Array.isArray(value);
	const proto = Object.getPrototypeOf(value);
	if (!array && proto !== Object.prototype && proto !== null)
		throw new TypeError("Expected a plain descriptor");
	const result: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(value)) {
		if (array && key === "length") continue;
		const property = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || !property?.enumerable || !("value" in property))
			throw new TypeError("Descriptors must contain only enumerable data properties");
		result[key] = captureStackDescriptor(property.value);
	}
	if (array) {
		if (
			Object.keys(result).length !== value.length ||
			Object.keys(result).some((key, i) => key !== String(i))
		)
			throw new TypeError("Descriptor arrays must be dense");
		return Object.freeze(Object.values(result)) as T;
	}
	return Object.freeze(result) as T;
}

export function missingStackBinding(capability: StackCapability, name: string): never {
	throw new RolebookConfigurationError(
		"CAPABILITY_UNAVAILABLE",
		`${capability} requires ${name}`,
		capability,
		[name],
		`Configure ${name} before constructing the sharing stack.`,
	);
}

function invitationsUnavailable(): never {
	return missingStackBinding("emailInvitations", "invitationTokens");
}
export const disabledStackTokens: InvitationTokenProtector = Object.freeze({
	issue: invitationsUnavailable,
	digest: invitationsUnavailable,
});

export function stackMigrationPlan<T extends { readonly name: string; readonly sql: string }, R>(
	input: readonly T[],
	apply: () => Promise<void>,
	rollback: (dropAudit: boolean) => readonly R[],
) {
	const steps = Object.freeze(input.map((step) => Object.freeze({ ...step })));
	return Object.freeze({
		steps,
		compile: () =>
			steps.map((step) => `-- ${step.name}\n${step.sql.trim().replace(/;?$/, ";")}`).join("\n\n"),
		apply,
		rollback: (options?: { readonly dropAudit?: boolean }) =>
			Object.freeze(
				rollback(options?.dropAudit === true).map((step) => Object.freeze({ ...step })),
			),
	});
}
