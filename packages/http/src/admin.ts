/**
 * The opt-in tenant-admin sub-router's closed operation table. It holds only workflows a tenant
 * actor may run on its own tenant: governance requests, Guardrails approvals, and access
 * inspection. Operator surfaces (`policies.*`, `customRoles.*`, `guardrails.activate`) are never
 * part of it; see `docs/SECURITY_MODEL.md`.
 */
export const TENANT_ADMIN_OPERATIONS = Object.freeze([
	"governance.listRequests",
	"governance.approve",
	"governance.reject",
	"governance.cancel",
	"governance.apply",
	"guardrails.approvals.list",
	"guardrails.approvals.approve",
	"guardrails.approvals.reject",
	"guardrails.approvals.cancel",
	"access.forPerson",
	"access.explain",
] as const);

export type TenantAdminOperation = (typeof TENANT_ADMIN_OPERATIONS)[number];

/** Operation-name prefixes the tenant-admin sub-router never serves, whatever a build adds. */
export const TENANT_ADMIN_REFUSED_PREFIXES = Object.freeze([
	"policies.",
	"customRoles.",
	"guardrails.activate",
] as const);

export function isTenantAdminOperation(value: string): value is TenantAdminOperation {
	return (
		(TENANT_ADMIN_OPERATIONS as readonly string[]).includes(value) &&
		!TENANT_ADMIN_REFUSED_PREFIXES.some((prefix) => value.startsWith(prefix))
	);
}

/** The only body keys each operation accepts; any other key is refused, never dropped. */
export const TENANT_ADMIN_OPERATION_KEYS: Readonly<
	Record<TenantAdminOperation, readonly string[]>
> = Object.freeze({
	"governance.listRequests": Object.freeze(["cursor", "limit", "status", "resource"]),
	"governance.approve": Object.freeze(["requestId"]),
	"governance.reject": Object.freeze(["requestId"]),
	"governance.cancel": Object.freeze(["requestId"]),
	"governance.apply": Object.freeze(["requestId"]),
	"guardrails.approvals.list": Object.freeze(["status", "subject", "policyId", "limit"]),
	"guardrails.approvals.approve": Object.freeze(["requestId", "comment"]),
	"guardrails.approvals.reject": Object.freeze(["requestId", "comment"]),
	"guardrails.approvals.cancel": Object.freeze(["requestId"]),
	"access.forPerson": Object.freeze(["subject", "type", "cursor", "limit"]),
	"access.explain": Object.freeze(["resource", "action", "subject", "field"]),
});
