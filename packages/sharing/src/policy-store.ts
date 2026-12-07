import type { ResourceRef } from "@rolebook/core";
import { validAuditEventId, validOpaqueId } from "./commands.js";
import { PolicyAdministrationError } from "./errors.js";
import { MAX_AUDIT_EVENT_ID_LENGTH, MAX_OPAQUE_ID_LENGTH } from "./types.js";

export const MAX_POLICY_DOCUMENT_BYTES = 1_048_576;
export const MAX_POLICY_LABEL_LENGTH = 128;
export const MAX_POLICY_PAGE_LIMIT = 100;
/** Available, exceeding, and invalid roles. Deleted roles do not count. */
export const MAX_CUSTOM_ROLES_PER_TENANT = 32;
/** Live roles and tombstones together. */
export const MAX_CUSTOM_ROLE_RECORDS_PER_TENANT = 256;
/** Operator-supplied rules on one custom role. */
export const MAX_CUSTOM_ROLE_RULES = 64;
/** Equals `MAX_ACCESS_BATCH_SIZE`. */
export const MAX_IMPACT_PAIRS = 200;
export const MAX_IMPACT_SUBJECTS = 20;
export const MAX_IMPACT_CANDIDATES_PER_SUBJECT = 50;
export const CUSTOM_ROLE_LABEL = /^custom:[a-z][a-z0-9_]{0,47}$/;
export const CUSTOM_POLICY_ROLE_PREFIX = "rolebook.custom.";
export const POLICY_DIGEST = /^sha256:[0-9a-f]{64}$/;
/** A decimal counter. Callers also require `BigInt(value) <= MAX_POLICY_COUNTER`. */
export const POLICY_GENERATION = /^(0|[1-9][0-9]{0,18})$/;
export const MAX_POLICY_COUNTER = 9_223_372_036_854_775_807n;
export type CustomRoleLabel = `custom:${string}`;

export interface ActivePolicyPointer {
	readonly generation: string;
	/** Null exactly when `generation` is `"0"`. */
	readonly digest: string | null;
}

export interface StoredPolicyVersion {
	readonly digest: string;
	/** `canonicalPolicyJson` output. The version label is not part of it. */
	readonly document: string;
	readonly label?: string;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
}

export type PolicyVersionSummary = Omit<StoredPolicyVersion, "document">;

export interface PolicyActivation {
	readonly generation: string;
	readonly digest: string;
	readonly activatedAt: Date;
	readonly activatedBy: ResourceRef;
}

export interface StoredCustomRole {
	/** `validOpaqueId`: 1..`MAX_OPAQUE_ID_LENGTH` UTF-16 units. */
	readonly tenantId: string;
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	/**
	 * `canonicalValueJson` of the captured operator rules. Decoded with `JSON.parse` inside `try`
	 * and captured again; anything else makes the role `invalid`.
	 */
	readonly rules: string;
	readonly definedAtRevision: string;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
	readonly updatedAt: Date;
	readonly updatedBy: ResourceRef;
	readonly deletedAt?: Date;
}

/** An identifiable row whose other columns do not decode. The role is `invalid`. */
export interface UndecodableCustomRole {
	readonly resourceType: string;
	readonly name: string;
	readonly undecodable: true;
}

export interface TenantCustomRoles {
	readonly revision: string;
	/** Every row of the tenant, tombstones included, ordered by `(resourceType, name)`. */
	readonly roles: readonly (StoredCustomRole | UndecodableCustomRole)[];
}

export interface ExpectedPolicy {
	readonly generation: string;
	readonly tenantRolesRevision: string;
}

export type PolicyFenceResult = true | "policy_generation_changed" | "tenant_roles_changed";

export interface PolicyAuditEvent {
	/** `validAuditEventId`. */
	readonly id: string;
	/** When present, `validOpaqueId`. */
	readonly tenantId?: string;
	readonly action:
		| "policy.version_saved"
		| "policy.activated"
		| "custom_role.defined"
		| "custom_role.deleted";
	readonly digest?: string;
	readonly generation?: string;
	readonly resourceType?: string;
	readonly roleName?: string;
	readonly actor: ResourceRef;
	readonly occurredAt: Date;
}

/**
 * Tenant ids are opaque ids (`validOpaqueId`): a non-empty string of at most
 * `MAX_OPAQUE_ID_LENGTH` (128) UTF-16 units, the same limit `customRoles.define` uses. Every
 * method that stores a tenant id — `saveVersion`, `activate`, `writeTenantRole`,
 * `deleteTenantRole`, and the policy fence — refuses any other value with
 * `PolicyAdministrationError` code `INVALID_TENANT` before it writes. A tenant id read back
 * from storage that fails the same check is corrupt (`PolicyStoreRowError`). Audit event ids
 * are `validAuditEventId` (`INVALID_AUDIT_EVENT`); digests that a version or activation cursor
 * can carry are `POLICY_DIGEST` (`INVALID_DIGEST`). `writeTenantRole`, `deleteTenantRole` and
 * `writeTenantRoleSet` must validate every field of every audit event with
 * `assertPolicyAuditEventFields` before they write: an invalid tenant id on an event is
 * `INVALID_TENANT`, any other invalid field `INVALID_AUDIT_EVENT`.
 */
export interface PolicyStore {
	readActivePointer(): Promise<ActivePolicyPointer>;
	readVersion(input: { readonly digest: string }): Promise<StoredPolicyVersion | undefined>;
	/** Newest `createdAt` first, ties by `digest` ascending. Cursor is store-opaque, at most `MAX_POLICY_CURSOR_LENGTH` characters. */
	listVersions(input: { readonly limit: number; readonly cursor?: string }): Promise<{
		readonly versions: readonly PolicyVersionSummary[];
		readonly nextCursor?: string;
	}>;
	/** Highest generation first. */
	listActivations(input: { readonly limit: number; readonly cursor?: string }): Promise<{
		readonly activations: readonly PolicyActivation[];
		readonly nextCursor?: string;
	}>;
	/** Insert when absent. An existing digest is left untouched, so its label and creator win. */
	saveVersion(input: {
		readonly version: StoredPolicyVersion;
		readonly audit: PolicyAuditEvent;
	}): Promise<"saved" | "exists">;
	/** Compare-and-swap the active pointer. Activation history and audit commit with it. */
	activate(input: {
		readonly digest: string;
		readonly expectedGeneration: string;
		readonly activatedAt: Date;
		readonly activatedBy: ResourceRef;
		readonly audit: PolicyAuditEvent;
	}): Promise<
		| { readonly status: "activated"; readonly generation: string }
		| { readonly status: "conflict"; readonly generation: string }
		| { readonly status: "already_active"; readonly generation: string }
		| { readonly status: "not_found" }
		| { readonly status: "exhausted" }
	>;
	/** `"0"` when the tenant has never written a custom role. */
	readTenantRolesRevision(input: { readonly tenantId: string }): Promise<string>;
	/**
	 * One consistent read of the revision and the rows. Throws `PolicyStoreRowError` only for
	 * tenant-wide corruption. One undecodable identifiable row is returned as `UndecodableCustomRole`.
	 */
	readTenantRoles(input: { readonly tenantId: string }): Promise<TenantCustomRoles>;
	/**
	 * Insert or replace a live role. Compare-and-swap on the revision and the active generation.
	 * `role.tenantId` must be `validOpaqueId`; a longer id is refused with `INVALID_TENANT` and
	 * nothing is written.
	 */
	writeTenantRole(input: {
		readonly role: Omit<StoredCustomRole, "definedAtRevision" | "deletedAt">;
		readonly expectedRevision: string;
		readonly expectedGeneration: string;
		readonly audit: PolicyAuditEvent;
	}): Promise<
		| { readonly status: "applied"; readonly revision: string }
		| { readonly status: "conflict" }
		| { readonly status: "generation_conflict" }
		| { readonly status: "retired" }
		| { readonly status: "too_many" }
		| { readonly status: "exhausted" }
	>;
	/**
	 * Tombstone a live role. Compare-and-swap on the revision. `tenantId` must be `validOpaqueId`;
	 * a longer id is refused with `INVALID_TENANT` and nothing is written.
	 */
	deleteTenantRole(input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly name: CustomRoleLabel;
		readonly expectedRevision: string;
		readonly deletedAt: Date;
		readonly deletedBy: ResourceRef;
		readonly audit: PolicyAuditEvent;
	}): Promise<
		| { readonly status: "applied"; readonly revision: string }
		| { readonly status: "conflict" }
		| { readonly status: "not_found" }
		| { readonly status: "exhausted" }
	>;
	/**
	 * Apply several role changes as one write: every `define` (insert or replace a live role) and
	 * every `remove` (tombstone a live role), one revision bump and every audit event commit in one
	 * transaction, or nothing does. The active generation and the tenant's revision are compared
	 * first, under the same locks `writeTenantRole` takes, so a concurrent role write or publish
	 * answers `generation_conflict` or `conflict` before anything else is judged. Then a `define`
	 * naming a tombstone is `retired`, a `remove` naming no live role is `not_found`, and a result
	 * over `MAX_CUSTOM_ROLES_PER_TENANT` live roles or `MAX_CUSTOM_ROLE_RECORDS_PER_TENANT` rows is
	 * `too_many`. Every defined role's `definedAtRevision` is the new revision; a removed role keeps
	 * its own, as `deleteTenantRole` leaves it.
	 *
	 * The changes must be non-empty, name each `(resourceType, name)` at most once across both
	 * lists, all belong to `tenantId`, and carry exactly one audit event each; anything else throws
	 * `TypeError` and writes nothing. Optional: `customRoles.set` exists only on an instance whose
	 * store implements it. The memory, SQLite and PostgreSQL stores do.
	 */
	writeTenantRoleSet?(
		input: TenantRoleSetWrite,
	): Promise<
		| { readonly status: "applied"; readonly revision: string }
		| { readonly status: "conflict" }
		| { readonly status: "generation_conflict" }
		| { readonly status: "retired" }
		| { readonly status: "not_found" }
		| { readonly status: "too_many" }
		| { readonly status: "exhausted" }
	>;
	/** Newest `occurredAt` first, ties by event id descending. */
	listAudit(input: {
		readonly limit: number;
		readonly cursor?: string;
		readonly tenantId?: string;
	}): Promise<{
		readonly events: readonly PolicyAuditEvent[];
		readonly nextCursor?: string;
	}>;
	/**
	 * Tenants with at least one row, ascending tenant id. Used by `previewCustomRoles`. A stored
	 * tenant id that is not `validOpaqueId` throws `PolicyStoreRowError` instead of issuing a cursor.
	 */
	listTenantsWithCustomRoles(input: { readonly limit: number; readonly cursor?: string }): Promise<{
		readonly tenantIds: readonly string[];
		readonly nextCursor?: string;
	}>;
}

/** One `PolicyStore.writeTenantRoleSet` call. */
export interface TenantRoleSetWrite {
	readonly tenantId: string;
	/** Roles to insert or replace, each as `writeTenantRole` takes it. */
	readonly define: readonly Omit<StoredCustomRole, "definedAtRevision" | "deletedAt">[];
	/** Live roles to tombstone. */
	readonly remove: readonly { readonly resourceType: string; readonly name: CustomRoleLabel }[];
	readonly expectedRevision: string;
	readonly expectedGeneration: string;
	/** `deletedAt` and `updatedAt` of every removed role. */
	readonly removedAt: Date;
	readonly removedBy: ResourceRef;
	/** One event per change, `custom_role.defined` or `custom_role.deleted`, in any order. */
	readonly audit: readonly PolicyAuditEvent[];
}

/**
 * The input rules every `writeTenantRoleSet` shares: a non-empty change list naming each role
 * once, in one tenant, and exactly one valid audit event per change, naming that tenant, that
 * role's resource type and name, and `custom_role.defined` for a definition or
 * `custom_role.deleted` for a removal. Throws before any write.
 */
export function assertTenantRoleSetWrite(input: TenantRoleSetWrite): void {
	assertPolicyTenantId(input.tenantId);
	const changes = input.define.length + input.remove.length;
	if (changes === 0) throw new TypeError("a role set write needs at least one change");
	if (input.audit.length !== changes)
		throw new TypeError("a role set write needs exactly one audit event per change");
	const keys = new Set<string>();
	for (const role of [...input.define, ...input.remove]) {
		if (!CUSTOM_ROLE_LABEL.test(role.name)) throw new TypeError("invalid custom role name");
		const key = JSON.stringify([role.resourceType, role.name]);
		if (keys.has(key)) throw new TypeError("a role set write names a role twice");
		keys.add(key);
	}
	for (const role of input.define) {
		if (role.tenantId !== input.tenantId)
			throw new TypeError("a role set write spans more than one tenant");
	}
	const expected = new Map<string, PolicyAuditEvent["action"]>();
	for (const role of input.define)
		expected.set(JSON.stringify([role.resourceType, role.name]), "custom_role.defined");
	for (const role of input.remove)
		expected.set(JSON.stringify([role.resourceType, role.name]), "custom_role.deleted");
	for (const event of input.audit) {
		assertPolicyAuditEventFields(event);
		if (event.tenantId !== input.tenantId)
			throw new TypeError("a role set audit event names another tenant");
		// Every field is checked by its own type first, so a missing one never matches a missing
		// expectation. Each change is consumed once; a second event for it finds nothing left.
		if (
			typeof event.resourceType !== "string" ||
			typeof event.roleName !== "string" ||
			(event.action !== "custom_role.defined" && event.action !== "custom_role.deleted")
		)
			throw new TypeError("a role set audit event must name a role change");
		const key = JSON.stringify([event.resourceType, event.roleName]);
		const action = expected.get(key);
		if (action === undefined || action !== event.action)
			throw new TypeError("a role set audit event does not match exactly one change");
		expected.delete(key);
	}
	if (expected.size !== 0) throw new TypeError("a role set change has no audit event");
}

/** Refuse a tenant id the policy cursors are not sized for. Same rule as `validOpaqueId`. */
export function assertPolicyTenantId(tenantId: unknown): asserts tenantId is string {
	if (!validOpaqueId(tenantId)) {
		throw new PolicyAdministrationError(
			"INVALID_TENANT",
			`tenant id must be a non-empty opaque ID of at most ${MAX_OPAQUE_ID_LENGTH} characters`,
		);
	}
}

/**
 * Refuse an audit event whose id cannot be issued as a policy cursor, and a tenant id on that
 * event that is not `validOpaqueId`.
 */
export function assertPolicyAuditEvent(event: Pick<PolicyAuditEvent, "id" | "tenantId">): void {
	if (!validAuditEventId(event.id)) {
		throw new PolicyAdministrationError(
			"INVALID_AUDIT_EVENT",
			`audit event id must be a string of 1 to ${MAX_AUDIT_EVENT_ID_LENGTH} characters whose JSON encoding fits a policy cursor`,
		);
	}
	if (event.tenantId !== undefined) assertPolicyTenantId(event.tenantId);
}

const POLICY_AUDIT_ACTIONS: ReadonlySet<unknown> = new Set<PolicyAuditEvent["action"]>([
	"policy.version_saved",
	"policy.activated",
	"custom_role.defined",
	"custom_role.deleted",
]);

/**
 * Refuse a policy audit event any field of which is not what `PolicyAuditEvent` declares:
 * `assertPolicyAuditEvent`'s id and tenant id, a known `action`, an `actor` whose `type` and `id`
 * are opaque ids, an `occurredAt` that is a valid `Date`, and, when present, a `POLICY_DIGEST`
 * `digest`, a `POLICY_GENERATION` `generation` of at most `MAX_POLICY_COUNTER`, and string
 * `resourceType` and `roleName`. An invalid tenant id throws `PolicyAdministrationError`
 * `INVALID_TENANT`; every other invalid field, the id included, throws `INVALID_AUDIT_EVENT`.
 */
export function assertPolicyAuditEventFields(event: PolicyAuditEvent): void {
	assertPolicyAuditEvent(event);
	const invalid = (field: string): never => {
		throw new PolicyAdministrationError("INVALID_AUDIT_EVENT", `audit event ${field} is invalid`);
	};
	if (!POLICY_AUDIT_ACTIONS.has(event.action)) invalid("action");
	const actor: unknown = event.actor;
	if (
		typeof actor !== "object" ||
		actor === null ||
		!validOpaqueId((actor as { type?: unknown }).type) ||
		!validOpaqueId((actor as { id?: unknown }).id)
	)
		invalid("actor");
	if (!(event.occurredAt instanceof Date) || Number.isNaN(event.occurredAt.getTime()))
		invalid("occurredAt");
	if (
		event.digest !== undefined &&
		(typeof event.digest !== "string" || !POLICY_DIGEST.test(event.digest))
	)
		invalid("digest");
	if (
		event.generation !== undefined &&
		(typeof event.generation !== "string" ||
			!POLICY_GENERATION.test(event.generation) ||
			BigInt(event.generation) > MAX_POLICY_COUNTER)
	)
		invalid("generation");
	if (event.resourceType !== undefined && typeof event.resourceType !== "string")
		invalid("resourceType");
	if (event.roleName !== undefined && typeof event.roleName !== "string") invalid("roleName");
}

/** Refuse a digest that is not `POLICY_DIGEST`. Version and activation cursors encode it. */
export function assertPolicyDigest(digest: unknown): asserts digest is string {
	if (typeof digest !== "string" || !POLICY_DIGEST.test(digest)) {
		throw new PolicyAdministrationError("INVALID_DIGEST", "digest must be a sha256 policy digest");
	}
}
