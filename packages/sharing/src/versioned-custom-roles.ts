/**
 * `customRoles` administration of a versioned instance. It reads the session's installed
 * generation and pinned tenant entries, and reports outcomes back only through
 * `invalidateTenant` and `markNotActive`; the session keeps every pointer, cache and epoch.
 */

import { definePolicy, type PolicyRule, type ResourceRef } from "@rolebook/core";
import { resourceConfiguration } from "./access.js";
import { ownDataRecord, validOpaqueId } from "./commands.js";
import {
	type CustomRoleStatus,
	type CustomRoleView,
	captureOperatorRules,
	classifyCustomRoles,
	customRoleDerivedName,
	customRolePermissionChanges,
	type DerivedRoleSource,
	policyLimitFailure,
	policyWithCustomRoles,
	ruleSetsDiffer,
	storedRulesJson,
} from "./custom-roles.js";
import { permissionsAboveTemplate, templateDerivedRules } from "./delegation.js";
import { PolicyUnavailableError } from "./errors.js";
import { inheritedInvitationsSafe } from "./governance-invitations.js";
import {
	CUSTOM_ROLE_LABEL,
	type CustomRoleLabel,
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_CUSTOM_ROLES_PER_TENANT,
	type PolicyAuditEvent,
	type PolicyStore,
	type StoredCustomRole,
	type TenantCustomRoles,
} from "./policy-store.js";
import { actorOf, type Generation, type PinnedTenant, tenantEnvelope } from "./versioned-state.js";

export interface CustomRoleAdministration {
	list(input: { readonly tenantId: string }): Promise<
		| {
				readonly ok: true;
				readonly code: "LISTED";
				readonly revision: string;
				readonly generation: string;
				readonly roles: readonly CustomRoleView[];
		  }
		| { readonly ok: false; readonly code: "INVALID_TENANT" }
	>;
	define(input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly name: CustomRoleLabel;
		readonly template: string;
		readonly rules: readonly PolicyRule[];
		readonly expectedRevision: string;
		readonly actor: ResourceRef;
	}): Promise<
		| { readonly ok: true; readonly code: "DEFINED"; readonly revision: string }
		| {
				readonly ok: false;
				readonly code: "CEILING_EXCEEDED";
				readonly permissions: readonly string[];
		  }
		| {
				readonly ok: false;
				readonly code: "CUSTOM_ROLE_INVALID";
				readonly reason: "name" | "rules" | "limits";
		  }
		| {
				readonly ok: false;
				readonly code:
					| "INVALID_TENANT"
					| "INVALID_ACTOR"
					| "UNKNOWN_RESOURCE_TYPE"
					| "TEMPLATE_UNKNOWN"
					| "TOO_MANY_CUSTOM_ROLES"
					| "CUSTOM_ROLE_NAME_RETIRED"
					| "REVISION_CONFLICT"
					| "GENERATION_CONFLICT"
					| "REVISION_EXHAUSTED";
		  }
	>;
	remove(input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly name: CustomRoleLabel;
		readonly expectedRevision: string;
		readonly actor: ResourceRef;
	}): Promise<
		| { readonly ok: true; readonly code: "REMOVED"; readonly revision: string }
		| {
				readonly ok: false;
				readonly code:
					| "INVALID_TENANT"
					| "INVALID_ACTOR"
					| "NOT_FOUND"
					| "REVISION_CONFLICT"
					| "REVISION_EXHAUSTED";
		  }
	>;
	/**
	 * Make `roles` the tenant's complete set of live custom roles, atomically. Every role in the set
	 * gets every check `define` makes; the per-tenant limits are counted on the result; a live role
	 * the set does not name is removed (tombstoned, so its name is retired). Then every change, one
	 * revision bump and one audit event per change commit in one store transaction, fenced on
	 * `expectedRevision` and on the generation the checks used, or nothing is written. A role that
	 * is already live with the same template and rules is not rewritten. A set that changes nothing
	 * writes nothing and answers `UNCHANGED` with the revision it read.
	 *
	 * Present only when the instance's policy store implements `writeTenantRoleSet`.
	 */
	set?(input: CustomRoleSetInput): Promise<CustomRoleSetResult>;
	/**
	 * Single-tenant dry run of `set`: every check `set` runs on `roles` as the complete desired set
	 * of `tenantId`'s live roles, then each role whose status would change, with its status before
	 * and after (`absent` for a role that does not exist on that side). Reads only `tenantId`'s
	 * custom-role rows and writes nothing. Never another tenant's rows: the cross-tenant candidate
	 * comparison is `policies.previewCustomRoles`. With `expectedGeneration` or `expectedRevision`, a
	 * set decided from another generation or revision answers `GENERATION_CONFLICT` or
	 * `REVISION_CONFLICT` before any role is checked, and the next `list` reads the store instead of
	 * this instance's cached view. Optional so an existing structural implementation
	 * stays valid; `createVersionedSharing()` always provides it.
	 */
	preview?(input: CustomRolePreviewSetInput): Promise<CustomRoleSetPreviewResult>;
	/**
	 * Single-tenant usage of custom role labels: the live memberships and open invitations holding
	 * each `(resourceType, label)` in `tenantId`, read by each resource type's adapter
	 * (`SharingAdapter.countRoleUsage`). `USAGE_UNSUPPORTED` when a named type's adapter does not
	 * implement that read. Optional like `preview`; `createVersionedSharing()` always provides it.
	 */
	usage?(input: CustomRoleUsageInput): Promise<CustomRoleUsageResult>;
}

export interface CustomRolePreviewSetInput {
	readonly tenantId: string;
	/** The complete desired set of live roles, as `set` takes it. */
	readonly roles: readonly CustomRoleSetEntry[];
	/**
	 * The revision the caller decided from, such as `list()`'s `revision`. When present, any other
	 * stored revision answers `REVISION_CONFLICT`. Omit it to preview against whatever is stored.
	 */
	readonly expectedRevision?: string;
	/**
	 * The policy generation the caller decided from, such as `list()`'s `generation`. When present,
	 * any other active generation answers `GENERATION_CONFLICT`. Omit it to preview under whatever
	 * generation is active.
	 */
	readonly expectedGeneration?: string;
}

/** A role status on one side of a preview; `absent` when the role does not exist there. */
export type CustomRolePreviewStatus = CustomRoleStatus | "absent";

export type CustomRoleSetPreviewResult =
	| {
			readonly ok: true;
			readonly code: "PREVIEWED";
			readonly tenantId: string;
			/** The tenant-roles revision the preview read; pass it to `set` as `expectedRevision`. */
			readonly revision: string;
			readonly generation: string;
			readonly changes: readonly {
				readonly resourceType: string;
				readonly name: CustomRoleLabel;
				readonly before: CustomRolePreviewStatus;
				readonly after: CustomRolePreviewStatus;
				/**
				 * The permissions the role's holders gain and lose. A role that stays available with
				 * changed rules is listed with its permission changes; see `customRolePermissionChanges`.
				 */
				readonly permissions: {
					readonly gained: readonly string[];
					readonly lost: readonly string[];
				};
			}[];
	  }
	| Exclude<
			CustomRoleSetResult,
			{ readonly ok: true } | { readonly code: "INVALID_ACTOR" | "REVISION_EXHAUSTED" }
	  >;

export interface CustomRoleUsageInput {
	readonly tenantId: string;
	readonly roles: readonly { readonly resourceType: string; readonly label: string }[];
}

/** The most `(resourceType, label)` pairs one `customRoles.usage` call counts. */
export const MAX_CUSTOM_ROLE_USAGE_QUERIES = 100;

export type CustomRoleUsageResult =
	| {
			readonly ok: true;
			readonly code: "COUNTED";
			readonly tenantId: string;
			readonly usage: readonly {
				readonly resourceType: string;
				readonly label: string;
				readonly memberships: number;
				readonly invitations: number;
			}[];
	  }
	| {
			readonly ok: false;
			readonly code:
				| "INVALID_TENANT"
				| "INVALID_ROLES"
				| "UNKNOWN_RESOURCE_TYPE"
				| "USAGE_UNSUPPORTED";
	  };

/** One role of a `customRoles.set` call. */
export interface CustomRoleSetEntry {
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	readonly rules: readonly PolicyRule[];
}

export interface CustomRoleSetInput {
	readonly tenantId: string;
	/** The complete desired set of live roles, at most `MAX_CUSTOM_ROLES_PER_TENANT`. */
	readonly roles: readonly CustomRoleSetEntry[];
	readonly expectedRevision: string;
	/**
	 * The policy generation the caller decided from, such as `list()`'s `generation`. When present,
	 * the set answers `GENERATION_CONFLICT` and writes nothing unless the instance validates under
	 * exactly that generation. Omit it to validate under whatever generation is active.
	 */
	readonly expectedGeneration?: string;
	readonly actor: ResourceRef;
}

/** The role a `customRoles.set` refusal is about. */
export interface CustomRoleSetRoleRef {
	readonly resourceType: string;
	readonly name: string;
}

export type CustomRoleSetResult =
	| { readonly ok: true; readonly code: "SET" | "UNCHANGED"; readonly revision: string }
	| {
			readonly ok: false;
			readonly code: "CEILING_EXCEEDED";
			readonly role: CustomRoleSetRoleRef;
			readonly permissions: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly code: "CUSTOM_ROLE_INVALID";
			/** `duplicate`: the set names this role twice. */
			readonly reason: "name" | "rules" | "limits" | "duplicate";
			/** Absent when the set as a whole does not compile beside the base policy. */
			readonly role?: CustomRoleSetRoleRef;
	  }
	| {
			readonly ok: false;
			readonly code:
				| "UNKNOWN_RESOURCE_TYPE"
				| "TEMPLATE_UNKNOWN"
				| "CUSTOM_ROLE_NAME_RETIRED"
				/** A stored row of the tenant does not decode; no set applies until it is repaired. */
				| "CUSTOM_ROLE_UNREADABLE";
			readonly role: CustomRoleSetRoleRef;
	  }
	| {
			readonly ok: false;
			readonly code:
				| "INVALID_TENANT"
				/** `roles` is not an array of plain role records. */
				| "INVALID_ROLES"
				| "TOO_MANY_CUSTOM_ROLES"
				| "REVISION_CONFLICT"
				| "GENERATION_CONFLICT";
	  }
	/** Apart from the codes above, so that `CustomRoleSetPreviewResult` can exclude this member. */
	| { readonly ok: false; readonly code: "INVALID_ACTOR" | "REVISION_EXHAUSTED" };

/** What custom-role administration may read from and report to its `VersionedSession`. */
export interface CustomRoleSessionAccess {
	readonly store: PolicyStore;
	/** Refresh the pointer when it is due, as every operation does first. */
	ensureFresh(): Promise<void>;
	/** The generation installed now. Callers take it once and keep it across their awaits. */
	active(): Generation;
	pinTenant(tenantId: string): Promise<PinnedTenant>;
	/**
	 * A role write was applied, or the store holds another revision than the caller decided from: the
	 * tenant's cached runtime must not be served again.
	 */
	invalidateTenant(tenantId: string): void;
	/** The store refused a write fenced on `generation`, or named another one as active. */
	markNotActive(generation: string): void;
	wallNow(): Date;
	audit(
		action: PolicyAuditEvent["action"],
		actor: ResourceRef,
		fields: Omit<PolicyAuditEvent, "id" | "action" | "actor" | "occurredAt">,
		occurredAt: Date,
	): PolicyAuditEvent;
}

export function createCustomRoleAdministration(
	session: CustomRoleSessionAccess,
): CustomRoleAdministration {
	const administration: CustomRoleAdministration = {
		list: (input) => listRoles(session, input),
		define: (input) => defineRole(session, input),
		remove: (input) => removeRole(session, input),
		...(typeof session.store.writeTenantRoleSet === "function"
			? { set: (input: CustomRoleSetInput) => setRoles(session, input) }
			: {}),
		preview: (input) => previewRoleSet(session, input),
		usage: (input) => roleUsage(session, input),
	};
	return Object.freeze(administration);
}

function rolesInvalid(reason: "name" | "rules" | "limits") {
	return Object.freeze({ ok: false as const, code: "CUSTOM_ROLE_INVALID" as const, reason });
}

async function listRoles(
	session: CustomRoleSessionAccess,
	input: Parameters<CustomRoleAdministration["list"]>[0],
) {
	const tenantIdValue = ownDataRecord(input)?.tenantId;
	const tenantId = typeof tenantIdValue === "string" ? tenantIdValue : "";
	if (!validOpaqueId(tenantId))
		return Object.freeze({ ok: false as const, code: "INVALID_TENANT" as const });
	const { active, entry } = await session.pinTenant(tenantId);
	return Object.freeze({
		ok: true as const,
		code: "LISTED" as const,
		revision: entry.revision,
		generation: active.generation,
		roles: entry.views,
	});
}

/**
 * Every check and the write's generation fence use the one generation installed after the
 * refresh, so a publish that lands while the tenant's roles are read makes the fenced write answer
 * `GENERATION_CONFLICT` instead of validating against one policy and writing under another.
 */
async function defineRole(
	session: CustomRoleSessionAccess,
	input: Parameters<CustomRoleAdministration["define"]>[0],
) {
	const source = ownDataRecord(input);
	const rules = captureOperatorRules(source?.rules);
	const tenantId = typeof source?.tenantId === "string" ? source.tenantId : "";
	const actor = actorOf(source?.actor);
	const resourceType = typeof source?.resourceType === "string" ? source.resourceType : "";
	const name = typeof source?.name === "string" ? source.name : "";
	const template = typeof source?.template === "string" ? source.template : "";
	const expectedRevision =
		typeof source?.expectedRevision === "string" ? source.expectedRevision : "";
	if (!validOpaqueId(tenantId))
		return Object.freeze({ ok: false as const, code: "INVALID_TENANT" as const });
	if (!actor) return Object.freeze({ ok: false as const, code: "INVALID_ACTOR" as const });
	await session.ensureFresh();
	const active = session.active();
	const configuration = resourceConfiguration(active.resources, resourceType);
	if (!configuration)
		return Object.freeze({ ok: false as const, code: "UNKNOWN_RESOURCE_TYPE" as const });
	const derivedName = customRoleDerivedName(resourceType, name);
	if (!CUSTOM_ROLE_LABEL.test(name) || !derivedName) return rolesInvalid("name");
	if (!Object.hasOwn(configuration.memberRoles, template) || CUSTOM_ROLE_LABEL.test(template)) {
		return Object.freeze({ ok: false as const, code: "TEMPLATE_UNKNOWN" as const });
	}
	const templateRole = configuration.memberRoles[template];
	if (!templateRole)
		return Object.freeze({ ok: false as const, code: "TEMPLATE_UNKNOWN" as const });
	if (!rules) return rolesInvalid("rules");
	const scope = active.policy.roles[templateRole]?.scope;
	if (scope === undefined) return rolesInvalid("rules");
	try {
		definePolicy({
			resources: active.policy.resources,
			roles: { [derivedName]: { scope, rules } } as never,
		});
	} catch (error) {
		return rolesInvalid(policyLimitFailure(error) ? "limits" : "rules");
	}
	const stored = await session.store.readTenantRoles({ tenantId });
	if (!tenantEnvelope(stored, tenantId)) throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
	const live = stored.roles.filter(
		(role): role is StoredCustomRole => !("undecodable" in role) && role.deletedAt === undefined,
	);
	const replacing = live.some((role) => role.resourceType === resourceType && role.name === name);
	if (!replacing && live.length + 1 > MAX_CUSTOM_ROLES_PER_TENANT) {
		return Object.freeze({ ok: false as const, code: "TOO_MANY_CUSTOM_ROLES" as const });
	}
	if (
		stored.roles.some(
			(role) =>
				role.resourceType === resourceType &&
				role.name === name &&
				"deletedAt" in role &&
				role.deletedAt !== undefined,
		)
	) {
		return Object.freeze({ ok: false as const, code: "CUSTOM_ROLE_NAME_RETIRED" as const });
	}
	const derived = templateDerivedRules(active.policy, templateRole, rules);
	if (!derived) return rolesInvalid("rules");
	try {
		const version = `${active.generation}:${active.digest};tenant-roles:preview`;
		const existing = classifyCustomRoles(
			active.policy,
			active.resources,
			{
				revision: stored.revision,
				roles: stored.roles.filter(
					(role) => role.resourceType !== resourceType || role.name !== name,
				),
			},
			version,
		);
		const proposed = [
			...existing.available,
			{ resourceType, templateRole, derivedName, derivedRules: derived },
		];
		const effective = policyWithCustomRoles(active.policy, version, proposed);
		if (!inheritedInvitationsSafe(effective, active.resources, "tenant", proposed))
			return rolesInvalid("rules");
	} catch (error) {
		// The existing tenant roles already fit beside the base policy, so the proposed set is
		// at most one role over Core's role cap, which Core reports as TOO_MANY_ROLES.
		return rolesInvalid(policyLimitFailure(error) ? "limits" : "rules");
	}
	const above = new Set<string>();
	for (const rule of rules) {
		const names = permissionsAboveTemplate(active.policy, templateRole, rule, derived);
		if (names === undefined) return rolesInvalid("rules");
		for (const permission of names) above.add(permission);
	}
	if (above.size > 0) {
		return Object.freeze({
			ok: false as const,
			code: "CEILING_EXCEEDED" as const,
			permissions: Object.freeze([...above].sort()),
		});
	}
	const occurredAt = session.wallNow();
	const expectedGeneration = active.generation;
	const written = await session.store.writeTenantRole({
		role: {
			tenantId,
			resourceType,
			name: name as CustomRoleLabel,
			template,
			rules: storedRulesJson(rules),
			createdAt: occurredAt,
			createdBy: actor,
			updatedAt: occurredAt,
			updatedBy: actor,
		},
		expectedRevision,
		expectedGeneration,
		audit: session.audit(
			"custom_role.defined",
			actor,
			{ tenantId, resourceType, roleName: name, generation: expectedGeneration },
			occurredAt,
		),
	});
	if (written.status === "applied") {
		session.invalidateTenant(tenantId);
		return Object.freeze({
			ok: true as const,
			code: "DEFINED" as const,
			revision: written.revision,
		});
	}
	if (written.status === "conflict")
		return Object.freeze({ ok: false as const, code: "REVISION_CONFLICT" as const });
	if (written.status === "generation_conflict") {
		session.markNotActive(expectedGeneration);
		return Object.freeze({ ok: false as const, code: "GENERATION_CONFLICT" as const });
	}
	if (written.status === "retired")
		return Object.freeze({ ok: false as const, code: "CUSTOM_ROLE_NAME_RETIRED" as const });
	if (written.status === "too_many")
		return Object.freeze({ ok: false as const, code: "TOO_MANY_CUSTOM_ROLES" as const });
	return Object.freeze({ ok: false as const, code: "REVISION_EXHAUSTED" as const });
}

async function removeRole(
	session: CustomRoleSessionAccess,
	input: Parameters<CustomRoleAdministration["remove"]>[0],
) {
	const source = ownDataRecord(input);
	const tenantId = typeof source?.tenantId === "string" ? source.tenantId : "";
	const actor = actorOf(source?.actor);
	const resourceType = typeof source?.resourceType === "string" ? source.resourceType : "";
	const name = typeof source?.name === "string" ? source.name : "";
	const expectedRevision =
		typeof source?.expectedRevision === "string" ? source.expectedRevision : "";
	if (!validOpaqueId(tenantId))
		return Object.freeze({ ok: false as const, code: "INVALID_TENANT" as const });
	if (!actor) return Object.freeze({ ok: false as const, code: "INVALID_ACTOR" as const });
	await session.ensureFresh();
	const generation = session.active().generation;
	if (!CUSTOM_ROLE_LABEL.test(name))
		return Object.freeze({ ok: false as const, code: "NOT_FOUND" as const });
	const occurredAt = session.wallNow();
	const written = await session.store.deleteTenantRole({
		tenantId,
		resourceType,
		name: name as CustomRoleLabel,
		expectedRevision,
		deletedAt: occurredAt,
		deletedBy: actor,
		audit: session.audit(
			"custom_role.deleted",
			actor,
			{ tenantId, resourceType, roleName: name, generation },
			occurredAt,
		),
	});
	if (written.status === "applied") {
		session.invalidateTenant(tenantId);
		return Object.freeze({
			ok: true as const,
			code: "REMOVED" as const,
			revision: written.revision,
		});
	}
	if (written.status === "conflict")
		return Object.freeze({ ok: false as const, code: "REVISION_CONFLICT" as const });
	if (written.status === "exhausted")
		return Object.freeze({ ok: false as const, code: "REVISION_EXHAUSTED" as const });
	return Object.freeze({ ok: false as const, code: "NOT_FOUND" as const });
}

interface CapturedSetEntry {
	readonly resourceType: string;
	readonly name: string;
	readonly template: string;
	/** `undefined` when the rules do not capture; refused at this role's turn. */
	readonly rules: readonly PolicyRule[] | undefined;
}

const TOO_MANY = Object.freeze({ ok: false as const, code: "TOO_MANY_CUSTOM_ROLES" as const });
const INVALID_ROLES = Object.freeze({ ok: false as const, code: "INVALID_ROLES" as const });

/**
 * Copy the requested set by own data descriptors before any await, as `define` copies one role.
 * The length is checked before any entry is read, so an oversized set costs nothing to copy.
 */
function captureRoleSet(value: unknown): readonly CapturedSetEntry[] | "too_many" | undefined {
	try {
		if (!Array.isArray(value)) return undefined;
		const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (typeof length !== "number" || !Number.isInteger(length) || length < 0) return undefined;
		if (length > MAX_CUSTOM_ROLES_PER_TENANT) return "too_many";
		if (Reflect.ownKeys(value).length !== length + 1) return undefined;
		const entries: CapturedSetEntry[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
			const source = ownDataRecord(descriptor.value);
			if (!source) return undefined;
			const { resourceType, name, template } = source;
			if (typeof resourceType !== "string" || typeof name !== "string") return undefined;
			if (typeof template !== "string") return undefined;
			entries.push(
				Object.freeze({ resourceType, name, template, rules: captureOperatorRules(source.rules) }),
			);
		}
		return Object.freeze(entries);
	} catch {
		return undefined;
	}
}

interface CheckedSetEntry {
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	readonly templateRole: string;
	readonly derivedName: string;
	readonly rules: readonly PolicyRule[];
	readonly storedRules: string;
}

const setRoleRef = (entry: { readonly resourceType: string; readonly name: string }) =>
	Object.freeze({ resourceType: entry.resourceType, name: entry.name });

const setRefusal = <C extends string>(
	code: C,
	entry: { readonly resourceType: string; readonly name: string },
) => Object.freeze({ ok: false as const, code, role: setRoleRef(entry) });

const setInvalid = (
	reason: "name" | "rules" | "limits" | "duplicate",
	entry?: { readonly resourceType: string; readonly name: string },
) =>
	Object.freeze({
		ok: false as const,
		code: "CUSTOM_ROLE_INVALID" as const,
		reason,
		...(entry ? { role: setRoleRef(entry) } : {}),
	});

/** An optional precondition. A present value that is not a string can equal nothing: it conflicts. */
function expectedValue(
	source: Readonly<Record<string, unknown>> | undefined,
	key: "expectedRevision" | "expectedGeneration",
): string | undefined {
	if (source === undefined || !Object.hasOwn(source, key)) return undefined;
	const value = source[key];
	return typeof value === "string" ? value : "";
}

/**
 * The generation `set` and `preview` check roles under, or `undefined` for a generation conflict.
 * A generation the caller named is compared with the store's active one, not with this instance's
 * view, before any check runs, so every later refusal is computed under exactly that generation. The
 * view is reloaded first when the store has moved on.
 */
async function decidedActive(
	session: CustomRoleSessionAccess,
	decidedGeneration: string | undefined,
): Promise<Generation | undefined> {
	await session.ensureFresh();
	const active = session.active();
	if (decidedGeneration === undefined) return active;
	const pointer = await session.store.readActivePointer();
	let current = active;
	if (pointer.generation !== active.generation) {
		session.markNotActive(active.generation);
		await session.ensureFresh();
		current = session.active();
	}
	return decidedGeneration === pointer.generation && decidedGeneration === current.generation
		? current
		: undefined;
}

const GENERATION_CONFLICT = Object.freeze({
	ok: false as const,
	code: "GENERATION_CONFLICT" as const,
});
const REVISION_CONFLICT = Object.freeze({
	ok: false as const,
	code: "REVISION_CONFLICT" as const,
});

/**
 * `customRoles.set`. The checks run in this order, the first failure answering: the input; then,
 * when `expectedGeneration` is given, that generation against the store's active generation (the
 * instance's view is reloaded first when the store has moved on), any difference answering
 * `GENERATION_CONFLICT` before a role is checked; then the stored rows, read in one consistent read (the revision, then any row that does not decode);
 * then each role in the order given with `define`'s checks that need no stored row (resource type,
 * name, duplicate, template, rules, the role on its own beside the base policy); then retired
 * names and the record limit; then each role's template-derived rules, the whole set beside the
 * base policy, and each role's template ceiling. Only then is anything written, in one store call
 * fenced on the revision read and the generation the checks used.
 */
async function setRoles(
	session: CustomRoleSessionAccess,
	input: CustomRoleSetInput,
): Promise<CustomRoleSetResult> {
	const source = ownDataRecord(input);
	const tenantId = typeof source?.tenantId === "string" ? source.tenantId : "";
	const actor = actorOf(source?.actor);
	const expectedRevision =
		typeof source?.expectedRevision === "string" ? source.expectedRevision : "";
	const decidedGeneration = expectedValue(source, "expectedGeneration");
	const entries = captureRoleSet(source?.roles);
	if (!validOpaqueId(tenantId))
		return Object.freeze({ ok: false as const, code: "INVALID_TENANT" as const });
	if (!actor) return Object.freeze({ ok: false as const, code: "INVALID_ACTOR" as const });
	if (entries === "too_many") return TOO_MANY;
	if (!entries) return INVALID_ROLES;
	const write = session.store.writeTenantRoleSet;
	if (typeof write !== "function") throw new PolicyUnavailableError("STORE_UNREACHABLE");
	// A publish after this read is caught by the write's generation fence.
	const active = await decidedActive(session, decidedGeneration);
	if (!active) return GENERATION_CONFLICT;
	const stored = await session.store.readTenantRoles({ tenantId });
	if (!tenantEnvelope(stored, tenantId)) throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
	if (stored.revision !== expectedRevision) {
		// The caller decided from another revision; a cached runtime it read may be the stale one.
		session.invalidateTenant(tenantId);
		return REVISION_CONFLICT;
	}
	const verdict = checkRoleSet(active, stored, entries);
	if (!("checked" in verdict)) return verdict;
	const { checked, storedByKey, keys } = verdict;
	const changed = checked.filter((entry) => {
		const row = storedByKey.get(JSON.stringify([entry.resourceType, entry.name]));
		return !row || row.template !== entry.template || row.rules !== entry.storedRules;
	});
	const removed = stored.roles.filter(
		(role): role is StoredCustomRole =>
			!("undecodable" in role) &&
			role.deletedAt === undefined &&
			!keys.has(JSON.stringify([role.resourceType, role.name])),
	);
	if (changed.length === 0 && removed.length === 0)
		return Object.freeze({
			ok: true as const,
			code: "UNCHANGED" as const,
			revision: stored.revision,
		});
	const occurredAt = session.wallNow();
	const expectedGeneration = active.generation;
	const audit = [
		...changed.map((entry) =>
			session.audit(
				"custom_role.defined",
				actor,
				{
					tenantId,
					resourceType: entry.resourceType,
					roleName: entry.name,
					generation: expectedGeneration,
				},
				occurredAt,
			),
		),
		...removed.map((role) =>
			session.audit(
				"custom_role.deleted",
				actor,
				{
					tenantId,
					resourceType: role.resourceType,
					roleName: role.name,
					generation: expectedGeneration,
				},
				occurredAt,
			),
		),
	];
	const written = await write.call(session.store, {
		tenantId,
		define: changed.map((entry) => ({
			tenantId,
			resourceType: entry.resourceType,
			name: entry.name,
			template: entry.template,
			rules: entry.storedRules,
			createdAt: occurredAt,
			createdBy: actor,
			updatedAt: occurredAt,
			updatedBy: actor,
		})),
		remove: removed.map((role) => ({ resourceType: role.resourceType, name: role.name })),
		expectedRevision,
		expectedGeneration,
		removedAt: occurredAt,
		removedBy: actor,
		audit,
	});
	if (written.status === "applied") {
		session.invalidateTenant(tenantId);
		return Object.freeze({ ok: true as const, code: "SET" as const, revision: written.revision });
	}
	if (written.status === "generation_conflict") {
		session.markNotActive(expectedGeneration);
		return Object.freeze({ ok: false as const, code: "GENERATION_CONFLICT" as const });
	}
	if (written.status === "exhausted")
		return Object.freeze({ ok: false as const, code: "REVISION_EXHAUSTED" as const });
	// The store compares the revision first, so the rows it judged are the rows read above. A
	// retired, missing or over-limit answer at the same revision is still no write: report it as the
	// conflict it can only come from, and let the caller read again.
	session.invalidateTenant(tenantId);
	return Object.freeze({ ok: false as const, code: "REVISION_CONFLICT" as const });
}

/**
 * Every check `customRoles.set` runs on a captured set against the stored rows and the active
 * generation, without writing: decodability, resource types, names, templates, rules, record
 * limits, retired names, compilation beside the base policy and the template ceiling.
 */
function checkRoleSet(
	active: Generation,
	stored: TenantCustomRoles,
	entries: readonly CapturedSetEntry[],
):
	| Exclude<CustomRoleSetPreviewResult, { readonly ok: true }>
	| {
			readonly checked: readonly CheckedSetEntry[];
			readonly storedByKey: ReadonlyMap<string, StoredCustomRole>;
			readonly keys: ReadonlySet<string>;
	  } {
	// A row that does not decode cannot be judged live or retired, so no set can say what replacing
	// or omitting it would do: every set is refused until it is removed or fixed locally.
	for (const role of stored.roles) {
		if ("undecodable" in role) return setRefusal("CUSTOM_ROLE_UNREADABLE", role);
	}
	const checked: CheckedSetEntry[] = [];
	const keys = new Set<string>();
	for (const entry of entries) {
		const configuration = resourceConfiguration(active.resources, entry.resourceType);
		if (!configuration) return setRefusal("UNKNOWN_RESOURCE_TYPE", entry);
		const derivedName = customRoleDerivedName(entry.resourceType, entry.name);
		if (!CUSTOM_ROLE_LABEL.test(entry.name) || !derivedName) return setInvalid("name", entry);
		const key = JSON.stringify([entry.resourceType, entry.name]);
		if (keys.has(key)) return setInvalid("duplicate", entry);
		keys.add(key);
		if (
			!Object.hasOwn(configuration.memberRoles, entry.template) ||
			CUSTOM_ROLE_LABEL.test(entry.template)
		)
			return setRefusal("TEMPLATE_UNKNOWN", entry);
		const templateRole = configuration.memberRoles[entry.template];
		if (!templateRole) return setRefusal("TEMPLATE_UNKNOWN", entry);
		if (!entry.rules) return setInvalid("rules", entry);
		const scope = active.policy.roles[templateRole]?.scope;
		if (scope === undefined) return setInvalid("rules", entry);
		try {
			definePolicy({
				resources: active.policy.resources,
				roles: { [derivedName]: { scope, rules: entry.rules } } as never,
			});
		} catch (error) {
			return setInvalid(policyLimitFailure(error) ? "limits" : "rules", entry);
		}
		checked.push({
			resourceType: entry.resourceType,
			name: entry.name as CustomRoleLabel,
			template: entry.template,
			templateRole,
			derivedName,
			rules: entry.rules,
			storedRules: storedRulesJson(entry.rules),
		});
	}
	const storedByKey = new Map<string, StoredCustomRole>();
	for (const role of stored.roles)
		if (!("undecodable" in role))
			storedByKey.set(JSON.stringify([role.resourceType, role.name]), role);
	let added = 0;
	for (const entry of checked) {
		const row = storedByKey.get(JSON.stringify([entry.resourceType, entry.name]));
		if (row && row.deletedAt !== undefined) return setRefusal("CUSTOM_ROLE_NAME_RETIRED", entry);
		if (!row) added += 1;
	}
	if (stored.roles.length + added > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT) return TOO_MANY;
	const derived: DerivedRoleSource[] = [];
	for (const entry of checked) {
		const derivedRules = templateDerivedRules(active.policy, entry.templateRole, entry.rules);
		if (!derivedRules) return setInvalid("rules", entry);
		derived.push({
			resourceType: entry.resourceType,
			templateRole: entry.templateRole,
			derivedName: entry.derivedName,
			derivedRules,
		});
	}
	try {
		const effective = policyWithCustomRoles(
			active.policy,
			`${active.generation}:${active.digest};tenant-roles:preview`,
			derived,
		);
		if (!inheritedInvitationsSafe(effective, active.resources, "tenant", derived))
			return setInvalid("rules");
	} catch (error) {
		return setInvalid(policyLimitFailure(error) ? "limits" : "rules");
	}
	for (const [index, entry] of checked.entries()) {
		const derivedRules = (derived[index] as DerivedRoleSource).derivedRules;
		const above = new Set<string>();
		for (const rule of entry.rules) {
			const names = permissionsAboveTemplate(active.policy, entry.templateRole, rule, derivedRules);
			if (names === undefined) return setInvalid("rules", entry);
			for (const permission of names) above.add(permission);
		}
		if (above.size > 0) {
			return Object.freeze({
				ok: false as const,
				code: "CEILING_EXCEEDED" as const,
				role: setRoleRef(entry),
				permissions: Object.freeze([...above].sort()),
			});
		}
	}
	return { checked, storedByKey, keys };
}

/**
 * `customRoles.preview`. The checks run in this order, the first failure answering: the input; then
 * `expectedGeneration`, as `set` compares it; then the stored rows, read in one consistent read,
 * `expectedGeneration` once more, and `expectedRevision`; then the live-role limit; then every check
 * of `checkRoleSet`. The conflicts come before any answer about a role, so a set built from a stale
 * list never refuses as invalid.
 */
async function previewRoleSet(
	session: CustomRoleSessionAccess,
	input: CustomRolePreviewSetInput,
): Promise<CustomRoleSetPreviewResult> {
	const source = ownDataRecord(input);
	const tenantId = typeof source?.tenantId === "string" ? source.tenantId : "";
	const decidedRevision = expectedValue(source, "expectedRevision");
	const decidedGeneration = expectedValue(source, "expectedGeneration");
	const entries = captureRoleSet(source?.roles);
	if (!validOpaqueId(tenantId))
		return Object.freeze({ ok: false as const, code: "INVALID_TENANT" as const });
	if (!entries) return INVALID_ROLES;
	const active = await decidedActive(session, decidedGeneration);
	if (!active) return GENERATION_CONFLICT;
	// The one read of role rows in this preview: the named tenant's, never another tenant's.
	const stored = await session.store.readTenantRoles({ tenantId });
	if (!tenantEnvelope(stored, tenantId)) throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
	// `set` has the write's generation fence; a preview compares again, since a publish during the
	// read can leave rows decided under a newer generation than `active`.
	if (decidedGeneration !== undefined && !(await decidedActive(session, decidedGeneration)))
		return GENERATION_CONFLICT;
	if (decidedRevision !== undefined && stored.revision !== decidedRevision) {
		// The caller decided from another revision; a cached runtime it read may be the stale one.
		session.invalidateTenant(tenantId);
		return REVISION_CONFLICT;
	}
	// After the conflicts: a set built from a stale list can be over the limit only because of it.
	if (entries === "too_many") return TOO_MANY;
	const verdict = checkRoleSet(active, stored, entries);
	if (!("checked" in verdict)) return verdict;
	const now = session.wallNow();
	const candidateRows: StoredCustomRole[] = [];
	for (const role of stored.roles) {
		if ("undecodable" in role) continue;
		const key = JSON.stringify([role.resourceType, role.name]);
		if (verdict.keys.has(key)) continue;
		candidateRows.push(role.deletedAt === undefined ? { ...role, deletedAt: now } : role);
	}
	for (const entry of verdict.checked) {
		const row = verdict.storedByKey.get(JSON.stringify([entry.resourceType, entry.name]));
		candidateRows.push({
			tenantId,
			resourceType: entry.resourceType,
			name: entry.name,
			template: entry.template,
			rules: entry.storedRules,
			definedAtRevision: row?.definedAtRevision ?? stored.revision,
			createdAt: row?.createdAt ?? now,
			createdBy: row?.createdBy ?? { type: "preview", id: "preview" },
			updatedAt: now,
			updatedBy: { type: "preview", id: "preview" },
		});
	}
	const label = `${active.generation}:${active.digest};tenant-roles:${stored.revision}`;
	const before = classifyCustomRoles(active.policy, active.resources, stored, label).views;
	const after = classifyCustomRoles(
		active.policy,
		active.resources,
		{ revision: stored.revision, roles: candidateRows },
		`${label};preview`,
	).views;
	const keyOf = (view: CustomRoleView) => JSON.stringify([view.resourceType, view.name]);
	const beforeByKey = new Map(before.map((view) => [keyOf(view), view]));
	const afterByKey = new Map(after.map((view) => [keyOf(view), view]));
	const changes = [];
	for (const key of [...new Set([...beforeByKey.keys(), ...afterByKey.keys()])].sort()) {
		const was = beforeByKey.get(key);
		const will = afterByKey.get(key);
		const view = (will ?? was) as CustomRoleView;
		const beforeStatus: CustomRolePreviewStatus = was?.status ?? "absent";
		const afterStatus: CustomRolePreviewStatus = will?.status ?? "absent";
		const rulesChanged =
			was !== undefined &&
			will !== undefined &&
			JSON.stringify(was.rules) !== JSON.stringify(will.rules);
		// Another template can carry other denies under the same operator rules.
		const templateChangedRules =
			was?.status === "available" &&
			will?.status === "available" &&
			was.template !== will.template &&
			ruleSetsDiffer(was.effectiveRules, will.effectiveRules);
		if (beforeStatus === afterStatus && !rulesChanged && !templateChangedRules) continue;
		changes.push(
			Object.freeze({
				resourceType: view.resourceType,
				name: view.name,
				before: beforeStatus,
				after: afterStatus,
				permissions: customRolePermissionChanges(was, will),
			}),
		);
	}
	return Object.freeze({
		ok: true as const,
		code: "PREVIEWED" as const,
		tenantId,
		revision: stored.revision,
		generation: active.generation,
		changes: Object.freeze(changes),
	});
}

async function roleUsage(
	session: CustomRoleSessionAccess,
	input: CustomRoleUsageInput,
): Promise<CustomRoleUsageResult> {
	const source = ownDataRecord(input);
	const tenantId = typeof source?.tenantId === "string" ? source.tenantId : "";
	if (!validOpaqueId(tenantId))
		return Object.freeze({ ok: false as const, code: "INVALID_TENANT" as const });
	const roles = source?.roles;
	if (!Array.isArray(roles) || roles.length > MAX_CUSTOM_ROLE_USAGE_QUERIES)
		return Object.freeze({ ok: false as const, code: "INVALID_ROLES" as const });
	const pairs: { readonly resourceType: string; readonly label: string }[] = [];
	for (const value of roles) {
		const entry = ownDataRecord(value);
		const resourceType = entry?.resourceType;
		const label = entry?.label;
		if (!validOpaqueId(resourceType) || !validOpaqueId(label))
			return Object.freeze({ ok: false as const, code: "INVALID_ROLES" as const });
		pairs.push({ resourceType, label });
	}
	await session.ensureFresh();
	const active = session.active();
	const byType = new Map<string, string[]>();
	for (const pair of pairs) {
		if (!resourceConfiguration(active.resources, pair.resourceType))
			return Object.freeze({ ok: false as const, code: "UNKNOWN_RESOURCE_TYPE" as const });
		byType.set(pair.resourceType, [...(byType.get(pair.resourceType) ?? []), pair.label]);
	}
	const counted = new Map<string, { readonly memberships: number; readonly invitations: number }>();
	for (const [resourceType, labels] of byType) {
		const adapter = resourceConfiguration(active.resources, resourceType)?.adapter;
		const count = adapter?.countRoleUsage;
		if (typeof count !== "function")
			return Object.freeze({ ok: false as const, code: "USAGE_UNSUPPORTED" as const });
		const rows = await count.call(adapter, { tenantId, roles: labels });
		for (const label of labels) {
			const row = rows.find((item) => item.role === label);
			if (
				!row ||
				!Number.isSafeInteger(row.memberships) ||
				!Number.isSafeInteger(row.invitations) ||
				row.memberships < 0 ||
				row.invitations < 0
			)
				throw new PolicyUnavailableError("STORE_UNREACHABLE");
			counted.set(JSON.stringify([resourceType, label]), {
				memberships: row.memberships,
				invitations: row.invitations,
			});
		}
	}
	return Object.freeze({
		ok: true as const,
		code: "COUNTED" as const,
		tenantId,
		usage: Object.freeze(
			pairs.map((pair) =>
				Object.freeze({
					...pair,
					...(counted.get(JSON.stringify([pair.resourceType, pair.label])) as {
						readonly memberships: number;
						readonly invitations: number;
					}),
				}),
			),
		),
	});
}
