import {
	canonicalValueJson,
	definePolicy,
	type PolicyCondition,
	PolicyError,
	type PolicyErrorCode,
	type PolicyRule,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { permissionsAboveTemplate, templateDerivedRules } from "./delegation.js";
import {
	CUSTOM_POLICY_ROLE_PREFIX,
	CUSTOM_ROLE_LABEL,
	type CustomRoleLabel,
	MAX_CUSTOM_ROLE_RULES,
	type StoredCustomRole,
	type TenantCustomRoles,
	type UndecodableCustomRole,
} from "./policy-store.js";
import type { SharingResourceConfigurations } from "./types.js";

export type CustomRoleStatus =
	| "available"
	| "retired"
	| "template_missing"
	| "invalid"
	| "exceeds_template";

export interface CustomRoleView {
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	readonly rules: readonly PolicyRule[];
	/** Operator rules. Empty when the stored rules do not decode. */
	readonly effectiveRules: readonly PolicyRule[];
	readonly status: CustomRoleStatus;
	/** Present only for `exceeds_template`: the uncovered concrete permissions, sorted. */
	readonly permissionsAboveTemplate?: readonly string[];
	readonly definedAtRevision: string;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
	readonly updatedAt: Date;
	readonly updatedBy: ResourceRef;
	readonly deletedAt?: Date;
}

/**
 * Core's `policyName` grammar and rule-shape limits (`MAX.fields`, condition nodes, depth).
 * Duplicated here because Rolebook does not export them.
 */
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const MAX_FIELDS = 64;
const MAX_CONDITION_NODES = 256;
const MAX_DEPTH = 16;

const POLICY_LIMIT_CODES: ReadonlySet<PolicyErrorCode> = new Set<PolicyErrorCode>([
	"TOO_MANY_ROLES",
	"TOO_MANY_RULES",
	"COMPILED_LIMIT_EXCEEDED",
]);

const EPOCH = new Date(0);
const EMPTY_ACTOR: ResourceRef = Object.freeze({ type: "", id: "" });
const RULE_KEYS = new Set(["effect", "permission", "where", "fields"]);

export interface AvailableCustomRole {
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	readonly templateRole: string;
	readonly derivedName: string;
	readonly operatorRules: readonly PolicyRule[];
	readonly derivedRules: readonly PolicyRule[];
	readonly view: CustomRoleView;
}

export interface ClassifiedCustomRoles {
	readonly views: readonly CustomRoleView[];
	readonly available: readonly AvailableCustomRole[];
	readonly unavailableRoles: ReadonlyMap<string, ReadonlySet<string>>;
	/**
	 * The subset of `unavailableRoles` positively retired (deleted) by the tenant: a proven
	 * tombstone. Undecodable or otherwise unusable live records are not in it.
	 */
	readonly retiredRoles: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The policy compiled while a classification was admitted, with the inputs it was built from. */
interface AdmittedPolicy {
	readonly base: RolebookPolicy;
	readonly version: string;
	readonly policy: RolebookPolicy;
}

/**
 * Keyed by the exact classification object, so the policy never appears on a public view and is
 * dropped with the classification.
 */
const admittedPolicies = new WeakMap<ClassifiedCustomRoles, AdmittedPolicy>();

/**
 * `base` plus the available roles of `classified`. Reuses the policy compiled during admission when
 * it was built from this same `base` object and `version`, and compiles it again otherwise.
 */
export function classifiedPolicy(
	base: RolebookPolicy,
	version: string,
	classified: ClassifiedCustomRoles,
): RolebookPolicy {
	const admitted = admittedPolicies.get(classified);
	return admitted?.base === base && admitted.version === version
		? admitted.policy
		: policyWithCustomRoles(base, version, classified.available);
}

/** `rolebook.custom.<resourceType>.<name>`, or `undefined` when that name is not a policy name. */
export function customRoleDerivedName(resourceType: string, name: string): string | undefined {
	if (!CUSTOM_ROLE_LABEL.test(name)) return undefined;
	const derived = `${CUSTOM_POLICY_ROLE_PREFIX}${resourceType}.${name.slice("custom:".length)}`;
	return POLICY_NAME.test(derived) ? derived : undefined;
}

function plainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function copyJson(
	value: unknown,
	depth: number,
	nodes: { count: number },
	seen: Set<object>,
): unknown {
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("non-finite");
		return value;
	}
	if (typeof value !== "object") throw new TypeError("value");
	if (seen.has(value)) throw new TypeError("cycle");
	if (depth > MAX_DEPTH) throw new TypeError("depth");
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
			const length = lengthDescriptor?.value;
			if (
				!lengthDescriptor ||
				!("value" in lengthDescriptor) ||
				typeof length !== "number" ||
				!Number.isInteger(length) ||
				length < 0
			) {
				throw new TypeError("array");
			}
			if (Reflect.ownKeys(value).length !== length + 1) throw new TypeError("array");
			const copy: unknown[] = [];
			for (let index = 0; index < length; index += 1) {
				const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
				if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
					throw new TypeError("sparse");
				}
				if (descriptor.value === undefined) throw new TypeError("undefined");
				nodes.count += 1;
				if (nodes.count > MAX_CONDITION_NODES) throw new TypeError("nodes");
				copy.push(copyJson(descriptor.value, depth + 1, nodes, seen));
			}
			return Object.freeze(copy);
		}
		if (!plainObject(value)) throw new TypeError("object");
		// Assignment onto `{}` invokes the `__proto__` setter and drops the key. A null-prototype
		// object plus defineProperty keeps that own data property for core to reject.
		const copy: Record<string, unknown> = Object.create(null);
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== "string") throw new TypeError("key");
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
				throw new TypeError("accessor");
			}
			if (descriptor.value === undefined) throw new TypeError("undefined");
			nodes.count += 1;
			if (nodes.count > MAX_CONDITION_NODES) throw new TypeError("nodes");
			Object.defineProperty(copy, key, {
				value: copyJson(descriptor.value, depth + 1, nodes, seen),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return Object.freeze(copy);
	} finally {
		seen.delete(value);
	}
}

function captureCondition(value: unknown, seen: Set<object>): PolicyCondition {
	const nodes = { count: 0 };
	return copyJson(value, 0, nodes, seen) as PolicyCondition;
}

function captureFields(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	const length = lengthDescriptor?.value;
	if (
		!lengthDescriptor ||
		!("value" in lengthDescriptor) ||
		typeof length !== "number" ||
		!Number.isInteger(length) ||
		length < 0 ||
		length > MAX_FIELDS
	) {
		return undefined;
	}
	if (Reflect.ownKeys(value).length !== length + 1) return undefined;
	const names: string[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
		if (typeof descriptor.value !== "string") return undefined;
		names.push(descriptor.value);
	}
	return Object.freeze(names);
}

function captureRule(source: object, seen: Set<object>): PolicyRule | undefined {
	if (seen.has(source)) return undefined;
	const descriptors = Object.getOwnPropertyDescriptors(source);
	const fields: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(descriptors)) {
		if (typeof key !== "string" || !RULE_KEYS.has(key)) return undefined;
		const descriptor = descriptors[key];
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
		if (descriptor.value === undefined) return undefined;
		fields[key] = descriptor.value;
	}
	const effect = fields.effect;
	const permission = fields.permission;
	if (effect !== "allow" && effect !== "deny") return undefined;
	if (typeof permission !== "string" || permission.length === 0) return undefined;
	seen.add(source);
	try {
		const where = Object.hasOwn(fields, "where") ? captureCondition(fields.where, seen) : undefined;
		const capturedFields = Object.hasOwn(fields, "fields")
			? captureFields(fields.fields)
			: undefined;
		if (Object.hasOwn(fields, "fields") && !capturedFields) return undefined;
		return Object.freeze({
			effect,
			permission,
			...(where === undefined ? {} : { where }),
			...(capturedFields === undefined ? {} : { fields: capturedFields }),
		});
	} finally {
		seen.delete(source);
	}
}

/**
 * Copy operator rules by own data descriptors before any await. Accessors, sparse arrays, cycles,
 * `undefined`, non-finite numbers, and values past the custom-role bounds fail the capture.
 * Object copies keep every own key, including `__proto__`, so policy validation can reject it.
 */
export function captureOperatorRules(value: unknown): readonly PolicyRule[] | undefined {
	try {
		if (!Array.isArray(value)) return undefined;
		const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (typeof length !== "number" || !Number.isInteger(length)) return undefined;
		if (length < 1 || length > MAX_CUSTOM_ROLE_RULES) return undefined;
		if (Reflect.ownKeys(value).length !== length + 1) return undefined;
		const rules: PolicyRule[] = [];
		const seen = new Set<object>([value]);
		for (let index = 0; index < length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
			const source = descriptor.value;
			if (!plainObject(source)) return undefined;
			const rule = captureRule(source, seen);
			if (!rule) return undefined;
			rules.push(rule);
		}
		return Object.freeze(rules);
	} catch {
		return undefined;
	}
}

export function storedRulesJson(rules: readonly PolicyRule[]): string {
	return canonicalValueJson(rules);
}

function decodeStoredRules(rules: string): readonly PolicyRule[] | undefined {
	try {
		return captureOperatorRules(JSON.parse(rules));
	} catch {
		return undefined;
	}
}

function isUndecodable(
	role: StoredCustomRole | UndecodableCustomRole,
): role is UndecodableCustomRole {
	return "undecodable" in role && role.undecodable === true;
}

function staticTemplate(
	resources: SharingResourceConfigurations,
	resourceType: string,
	template: string,
): string | undefined {
	const configuration = Object.hasOwn(resources, resourceType)
		? resources[resourceType]
		: undefined;
	if (!configuration) return undefined;
	if (!Object.hasOwn(configuration.memberRoles, template)) return undefined;
	if (CUSTOM_ROLE_LABEL.test(template)) return undefined;
	return configuration.memberRoles[template];
}

function viewOf(
	role: StoredCustomRole,
	status: CustomRoleStatus,
	operatorRules: readonly PolicyRule[],
	effectiveRules: readonly PolicyRule[],
	above: readonly string[] | undefined,
): CustomRoleView {
	return Object.freeze({
		resourceType: role.resourceType,
		name: role.name,
		template: role.template,
		rules: operatorRules,
		effectiveRules,
		status,
		...(above === undefined ? {} : { permissionsAboveTemplate: above }),
		definedAtRevision: role.definedAtRevision,
		createdAt: role.createdAt,
		createdBy: role.createdBy,
		updatedAt: role.updatedAt,
		updatedBy: role.updatedBy,
		...(role.deletedAt === undefined ? {} : { deletedAt: role.deletedAt }),
	});
}

function undecodableView(role: UndecodableCustomRole): CustomRoleView {
	return Object.freeze({
		resourceType: role.resourceType,
		name: role.name as CustomRoleLabel,
		template: "",
		rules: Object.freeze([]),
		effectiveRules: Object.freeze([]),
		status: "invalid",
		definedAtRevision: "0",
		createdAt: EPOCH,
		createdBy: EMPTY_ACTOR,
		updatedAt: EPOCH,
		updatedBy: EMPTY_ACTOR,
	});
}

function rememberUnavailable(
	unavailable: Map<string, Set<string>>,
	resourceType: string,
	name: string,
): void {
	if (!CUSTOM_ROLE_LABEL.test(name)) return;
	let names = unavailable.get(resourceType);
	if (!names) {
		names = new Set();
		unavailable.set(resourceType, names);
	}
	names.add(name);
}

interface Candidate {
	readonly role: StoredCustomRole;
	readonly operatorRules: readonly PolicyRule[];
	readonly derivedName: string;
	readonly templateRole: string;
	readonly derivedRules: readonly PolicyRule[];
	view: CustomRoleView;
}

/** What a derived policy role needs from a custom role. `AvailableCustomRole` satisfies it. */
export interface DerivedRoleSource {
	readonly resourceType: string;
	readonly templateRole: string;
	readonly derivedName: string;
	readonly derivedRules: readonly PolicyRule[];
}

/**
 * The one builder of "base policy plus derived roles": every custom role becomes a policy role
 * named `derivedName`, scoped like its template role, with its derived rules. Throws Core's
 * `PolicyError` when the result does not compile.
 */
export function policyWithCustomRoles(
	base: RolebookPolicy,
	version: string,
	roles: readonly DerivedRoleSource[],
): RolebookPolicy {
	const next: Record<string, unknown> = { ...base.roles };
	for (const role of roles) {
		next[role.derivedName] = {
			scope: base.roles[role.templateRole]?.scope ?? role.resourceType,
			rules: role.derivedRules,
		};
	}
	return definePolicy({
		version,
		resources: base.resources,
		roles: next as never,
	});
}

/**
 * Assign a status to every stored row and build the custom roles a tenant runtime can expose.
 * `definePolicy` runs once for the candidate set, then one role at a time when that fails.
 */
export function classifyCustomRoles(
	policy: RolebookPolicy,
	resources: SharingResourceConfigurations,
	tenantRoles: TenantCustomRoles,
	version: string,
): ClassifiedCustomRoles {
	const unavailable = new Map<string, Set<string>>();
	const retired = new Map<string, Set<string>>();
	const views: CustomRoleView[] = [];
	const candidates: Candidate[] = [];
	const ordered = tenantRoles.roles.slice().sort((left, right) => {
		if (left.resourceType < right.resourceType) return -1;
		if (left.resourceType > right.resourceType) return 1;
		if (left.name < right.name) return -1;
		if (left.name > right.name) return 1;
		return 0;
	});
	for (const role of ordered) {
		if (isUndecodable(role)) {
			views.push(undecodableView(role));
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		if (role.deletedAt !== undefined) {
			rememberUnavailable(retired, role.resourceType, role.name);
			views.push(
				viewOf(
					role,
					"retired",
					decodeStoredRules(role.rules) ?? Object.freeze([]),
					Object.freeze([]),
					undefined,
				),
			);
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		const templateRole = staticTemplate(resources, role.resourceType, role.template);
		if (!templateRole) {
			views.push(
				viewOf(
					role,
					"template_missing",
					decodeStoredRules(role.rules) ?? Object.freeze([]),
					Object.freeze([]),
					undefined,
				),
			);
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		const derivedName = customRoleDerivedName(role.resourceType, role.name);
		const decoded = decodeStoredRules(role.rules);
		if (!derivedName || !decoded) {
			views.push(viewOf(role, "invalid", Object.freeze([]), Object.freeze([]), undefined));
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		const derivedRules = templateDerivedRules(policy, templateRole, decoded);
		if (!derivedRules) {
			views.push(viewOf(role, "invalid", decoded, Object.freeze([]), undefined));
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		const above = new Set<string>();
		let unresolved = false;
		for (const rule of decoded) {
			const names = permissionsAboveTemplate(policy, templateRole, rule, derivedRules);
			if (!names) {
				if (names === undefined) unresolved = true;
				continue;
			}
			for (const name of names) above.add(name);
		}
		if (unresolved) {
			views.push(viewOf(role, "invalid", decoded, Object.freeze([]), undefined));
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		if (above.size > 0) {
			const permissions = Object.freeze([...above].sort());
			views.push(viewOf(role, "exceeds_template", decoded, Object.freeze([]), permissions));
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		const scope = policy.roles[templateRole]?.scope;
		if (scope === undefined) {
			views.push(viewOf(role, "invalid", decoded, Object.freeze([]), undefined));
			rememberUnavailable(unavailable, role.resourceType, role.name);
			continue;
		}
		candidates.push({
			role,
			operatorRules: decoded,
			derivedName,
			templateRole,
			derivedRules,
			view: viewOf(role, "available", decoded, derivedRules, undefined),
		});
	}
	const admitted = admitCandidates(policy, version, candidates, unavailable, views);
	const availableRoles = unavailableRolesOf(unavailable);
	const classified: ClassifiedCustomRoles = Object.freeze({
		views: Object.freeze(views),
		available: Object.freeze(admitted.roles),
		unavailableRoles: availableRoles,
		retiredRoles: unavailableRolesOf(retired),
	});
	if (admitted.policy)
		admittedPolicies.set(classified, { base: policy, version, policy: admitted.policy });
	return classified;
}

function unavailableRolesOf(
	source: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, ReadonlySet<string>> {
	const frozen = new Map<string, ReadonlySet<string>>();
	for (const [type, names] of source) frozen.set(type, Object.freeze(new Set(names)));
	return frozen;
}

function admitCandidates(
	policy: RolebookPolicy,
	version: string,
	candidates: Candidate[],
	unavailable: Map<string, Set<string>>,
	views: CustomRoleView[],
): { readonly roles: AvailableCustomRole[]; readonly policy?: RolebookPolicy } {
	const asRole = (candidate: Candidate): DerivedRoleSource => ({
		resourceType: candidate.role.resourceType,
		templateRole: candidate.templateRole,
		derivedName: candidate.derivedName,
		derivedRules: candidate.derivedRules,
	});
	const accept = (chosen: readonly Candidate[]): AvailableCustomRole[] =>
		chosen.map((candidate) => {
			views.push(candidate.view);
			return Object.freeze({
				resourceType: candidate.role.resourceType,
				name: candidate.role.name,
				template: candidate.role.template,
				templateRole: candidate.templateRole,
				derivedName: candidate.derivedName,
				operatorRules: candidate.operatorRules,
				derivedRules: candidate.derivedRules,
				view: candidate.view,
			});
		});
	if (candidates.length === 0) return { roles: [] };
	try {
		const compiled = policyWithCustomRoles(policy, version, candidates.map(asRole));
		return { roles: accept(candidates), policy: compiled };
	} catch {
		const chosen: Candidate[] = [];
		// Each success compiles every role chosen so far, so the last one is the admitted set.
		let compiled: RolebookPolicy | undefined;
		for (const candidate of candidates) {
			try {
				compiled = policyWithCustomRoles(policy, version, [...chosen, candidate].map(asRole));
				chosen.push(candidate);
			} catch {
				views.push(
					viewOf(candidate.role, "invalid", candidate.operatorRules, Object.freeze([]), undefined),
				);
				rememberUnavailable(unavailable, candidate.role.resourceType, candidate.role.name);
			}
		}
		return { roles: accept(chosen), ...(compiled === undefined ? {} : { policy: compiled }) };
	}
}

/**
 * One canonical string per rule, sorted. Two rule lists give equal arrays when they hold the same
 * rules the same number of times, in any order.
 */
function unorderedRules(rules: readonly PolicyRule[]): readonly string[] {
	return rules.map((rule) => canonicalValueJson(rule)).sort();
}

/** Whether two rule lists differ in more than the order of their rules. */
export function ruleSetsDiffer(left: readonly PolicyRule[], right: readonly PolicyRule[]): boolean {
	return JSON.stringify(unorderedRules(left)) !== JSON.stringify(unorderedRules(right));
}

/**
 * Whether `candidate` and any of `permissions` can name the same action: they are equal, or one is
 * the `type:*` wildcard of the other's type.
 */
function overlapsPermission(candidate: string, permissions: ReadonlySet<string>): boolean {
	if (permissions.has(candidate)) return true;
	const typePrefix = candidate.slice(0, candidate.indexOf(":") + 1);
	if (candidate.endsWith(":*"))
		return [...permissions].some((permission) => permission.startsWith(typePrefix));
	return permissions.has(`${typePrefix}*`);
}

/**
 * Whether `denies` withdraw all of `permission`: they name it, or name the `type:*` wildcard of its
 * type. A deny on one permission does not cover a wildcard, which still grants the rest of its type.
 */
function coveredBy(permission: string, denies: ReadonlySet<string>): boolean {
	if (denies.has(permission)) return true;
	const type = permission.slice(0, permission.indexOf(":"));
	return !permission.endsWith(":*") && denies.has(`${type}:*`);
}

/**
 * The permissions one custom role grants or withdraws between two views of it, for a preview. A
 * role that is not `available` on a side contributes nothing there. Permissions are reported as the
 * rules name them, so a `type:*` wildcard is one entry and is not expanded.
 *
 * A side grants a permission when it has an allow for it by that name and no deny by the same name
 * or by its type's `type:*` wildcard. A permission only one side grants is gained or lost. A deny on
 * one permission is an exception to a wildcard allow: the wildcard is still granted, and the
 * exception is reported under its own name.
 *
 * A permission neither side grants is also gained when its deny is removed, the role is
 * `available` on both sides, no remaining deny overlaps it, and the allows that overlap it are the
 * same on both sides, in any order. Two rules overlap when they name the same permission or one is
 * the `type:*` wildcard of the other's type. With no such allow, only the restriction is gone and
 * another role must still allow the permission. Any other permission whose rules changed is
 * reported lost, the direction in which access may narrow: a new deny, a condition, a field limit,
 * a deny removed while another still overlaps or together with a change to an overlapping allow, an
 * allow added under a deny that covers it, or a permission not granted by a role that becomes
 * available or stops being available. Sorted, without duplicates.
 */
export function customRolePermissionChanges(
	before: CustomRoleView | undefined,
	after: CustomRoleView | undefined,
): { readonly gained: readonly string[]; readonly lost: readonly string[] } {
	const side = (view: CustomRoleView | undefined) => {
		const byPermission = new Map<string, string[]>();
		if (view?.status === "available")
			for (const rule of view.effectiveRules) {
				const rules = byPermission.get(rule.permission) ?? [];
				rules.push(canonicalValueJson(rule));
				byPermission.set(rule.permission, rules);
			}
		const allows = new Set(
			view?.status === "available"
				? view.effectiveRules
						.filter((rule) => rule.effect === "allow")
						.map((rule) => rule.permission)
				: [],
		);
		const denies = new Set(
			view?.status === "available"
				? view.effectiveRules
						.filter((rule) => rule.effect === "deny")
						.map((rule) => rule.permission)
				: [],
		);
		const allowsOverlapping = (permission: string): readonly PolicyRule[] =>
			view?.status === "available"
				? view.effectiveRules.filter(
						(rule) =>
							rule.effect === "allow" && overlapsPermission(rule.permission, new Set([permission])),
					)
				: [];
		return { byPermission, allows, denies, allowsOverlapping };
	};
	const was = side(before);
	const will = side(after);
	const availableThroughout = before?.status === "available" && after?.status === "available";
	const gained = new Set<string>();
	const lost = new Set<string>();
	for (const permission of new Set([...was.byPermission.keys(), ...will.byPermission.keys()])) {
		const allowedBefore = was.allows.has(permission) && !coveredBy(permission, was.denies);
		const allowedAfter = will.allows.has(permission) && !coveredBy(permission, will.denies);
		if (!allowedBefore && allowedAfter) gained.add(permission);
		else if (allowedBefore && !allowedAfter) lost.add(permission);
		else if (
			availableThroughout &&
			was.denies.has(permission) &&
			!overlapsPermission(permission, will.denies) &&
			!ruleSetsDiffer(was.allowsOverlapping(permission), will.allowsOverlapping(permission))
		)
			gained.add(permission);
		else if (
			JSON.stringify((was.byPermission.get(permission) ?? []).sort()) !==
			JSON.stringify((will.byPermission.get(permission) ?? []).sort())
		)
			lost.add(permission);
	}
	return Object.freeze({
		gained: Object.freeze([...gained].sort()),
		lost: Object.freeze([...lost].sort()),
	});
}

/**
 * Whether a `definePolicy` failure is one of the documented size limits, read from Core's stable
 * `PolicyError.code`. Anything else, including a non-`PolicyError`, is a rule failure.
 */
export function policyLimitFailure(error: unknown): boolean {
	return error instanceof PolicyError && POLICY_LIMIT_CODES.has(error.code);
}

export function resourcesWithCustomRoles(
	resources: SharingResourceConfigurations,
	available: readonly AvailableCustomRole[],
): SharingResourceConfigurations {
	const next: Record<string, unknown> = {};
	for (const [type, configuration] of Object.entries(resources)) {
		const added: Record<string, string> = {};
		for (const role of available) {
			if (role.resourceType === type) added[role.name] = role.derivedName;
		}
		next[type] = Object.freeze({
			...configuration,
			memberRoles: Object.freeze({ ...configuration.memberRoles, ...added }),
		});
	}
	return Object.freeze(next) as SharingResourceConfigurations;
}
