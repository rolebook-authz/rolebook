import type { TrustedResource } from "@rolebook/core";
import { evaluateLoadedFieldAccess, type SharingAccess } from "./access.js";
import { combinePartyDecisions } from "./delegated-authority-types.js";
import type {
	ResourceKey,
	SharingAccessSnapshot,
	SharingDecision,
	TenantContext,
	TenantPrincipal,
} from "./types.js";

// Managed SQL mappings are deliberately flat in v1. Storage adapters also reject
// case-folding collisions while binding their SQL identifiers.
const MANAGED_FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** One configured policy field declared by an immutable managed-update patch. */
export interface ManagedFieldRequest {
	readonly field: string;
}

export interface ManagedFieldDecision {
	readonly field: string;
	readonly before: SharingDecision;
	readonly after: SharingDecision;
}

export type ManagedFieldsAuthorization =
	| { readonly allowed: true; readonly decisions: readonly ManagedFieldDecision[] }
	| {
			readonly allowed: false;
			readonly phase: "before" | "after";
			readonly field: string;
			readonly decision: SharingDecision;
	  };

/**
 * Canonical field/post-state authorization for adapter-mediated updates. The adapter supplies
 * transaction-attested before/after snapshots and validates field mapping/value/physical-row
 * invariants. Every declared field is checked in both states, including a declared no-op.
 */
export function authorizeManagedFields(input: {
	readonly access: SharingAccess;
	readonly context: TenantContext;
	readonly request: { readonly resource: ResourceKey; readonly action: string };
	readonly principal: TenantPrincipal;
	readonly before: SharingAccessSnapshot;
	readonly after: SharingAccessSnapshot;
	readonly fields: readonly ManagedFieldRequest[];
}): ManagedFieldsAuthorization {
	if (!Array.isArray(input.fields) || input.fields.length === 0 || input.fields.length > 64) {
		throw new TypeError("Managed fields must contain 1 to 64 configured fields");
	}
	const seen = new Set<string>();
	const beforeDecisions = new Map<string, SharingDecision>();
	for (const item of input.fields) {
		const field = item?.field;
		const canonical = typeof field === "string" ? field.toLowerCase() : "";
		if (typeof field !== "string" || !MANAGED_FIELD.test(field) || seen.has(canonical)) {
			throw new TypeError("Managed fields must be unique configured field paths");
		}
		seen.add(canonical);
		const before = evaluateLoadedFieldAccess(
			input.access,
			input.context,
			input.request,
			input.principal,
			input.before,
			field,
		);
		if (!before.allowed)
			return Object.freeze({ allowed: false, phase: "before", field, decision: before });
		beforeDecisions.set(field, before);
	}

	// Do not run any post-state decision until every declared field has passed the
	// before-state phase. Storage adapters call this before generating their UPDATE.
	const decisions: ManagedFieldDecision[] = [];
	for (const item of input.fields) {
		const field = item.field;
		const before = beforeDecisions.get(field);
		if (!before) throw new TypeError("Managed field validation was not stable");
		const after = evaluateLoadedFieldAccess(
			input.access,
			input.context,
			input.request,
			input.principal,
			input.after,
			field,
		);
		if (!after.allowed)
			return Object.freeze({ allowed: false, phase: "after", field, decision: after });
		decisions.push(Object.freeze({ field, before, after }));
	}
	return Object.freeze({ allowed: true, decisions: Object.freeze(decisions) });
}

/** Parties and request facts already fenced and admitted by the locked delegation chain. */
export interface FlatMoveDelegation {
	readonly delegates: readonly TenantPrincipal[];
	readonly context?: Readonly<Record<string, unknown>>;
}

/** Parent rows have no separate Sharing authority on a flat move. Their actions come directly
 * from the adapter descriptor and use the exact locked parent snapshot in both passes. */
export function flatMoveParentDecision(
	access: SharingAccess,
	tenantId: string,
	subject: TenantPrincipal,
	resource: TrustedResource,
	permission: string,
	delegation?: FlatMoveDelegation,
) {
	const decide = (party: TenantPrincipal) =>
		access.authorizer
			.bind({
				subject: party.subject,
				assignments: party.assignments,
				principals: party.groups ?? [],
				context: { ...delegation?.context, tenantId },
			})
			.check({ resource, permission });
	const positive = decide(subject);
	if (!delegation) return positive.allowed ? "ALLOWED" : "REFUSED";
	return combinePartyDecisions(
		delegation.delegates.map((party) => decide(party).code),
		positive.code,
		delegation.delegates.length,
	);
}
