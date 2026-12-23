import { SharingAuditReadError } from "../src/internal/transaction-runtime.js";

/**
 * `instanceof` narrows to the class it names. `SharingAuditReadError` defines `Symbol.hasInstance`; if
 * that were a type predicate, a subclass would inherit it and narrow only to the base.
 */
class Derived extends SharingAuditReadError {
	readonly detail = "detail";
}

export function narrowed(value: unknown): string | undefined {
	if (value instanceof Derived) return value.detail;
	if (value instanceof SharingAuditReadError) return value.code;
	return undefined;
}
