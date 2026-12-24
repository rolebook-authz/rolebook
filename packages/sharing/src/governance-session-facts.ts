/**
 * Closed fact-class registry for ROLEBOOK-74.
 *
 * The version rolebook.governance.fact-registry/1 is fixed for this factory and is copied into
 * GOVERNANCE_SESSION_INDEPENDENT_WITNESS. A path is admitted only when this transaction binds that
 * exact leaf for Core: subject.type and subject.id from the party ref, a resource path that is an
 * own property of the attribute object passed to Core, context.tenant.id, or
 * context.sharing.revision. A durable name does not fence any other nested member. Session facts,
 * request-derived context, unknown roots, unregistered prefixes, overlapping classifications and a
 * missing leaf fail. Allow and deny are both walked, including exists, not, none, nested all and
 * any nodes, and fact-reference operands. An unrestricted allow does not exempt another condition.
 * delegation.session-facts/1 is not enabled. There is no authorization-result cache. The witness
 * is not an allow. Session facts are not loaded as authority and cannot create a subject or a grant.
 */
import type { PolicyCondition, PolicyRule, RolebookPolicy } from "@rolebook/core";
import { effectiveRules } from "./delegation.js";

export const GOVERNANCE_FACT_REGISTRY_VERSION = "rolebook.governance.fact-registry/1" as const;

/**
 * Named durable context leaves. "tenant" is only context.tenant.id. "sharing" is only
 * context.sharing.revision. The factory stores those values and the seal bind passes that same
 * object to Core. A listed name without the value, or any other member under the name, is not a
 * fenced path. Scalar tenantId and sharingRevision keys, session state and status flags are not
 * this set.
 */

export const GOVERNANCE_DURABLE_CONTEXT_NAMES = Object.freeze(["tenant", "sharing"] as const);
export type GovernanceDurableContextName = (typeof GOVERNANCE_DURABLE_CONTEXT_NAMES)[number];

const DURABLE_CONTEXT_NAMES: ReadonlySet<string> = new Set(GOVERNANCE_DURABLE_CONTEXT_NAMES);
const FACT_ROOTS = Object.freeze(["subject", "resource", "context", "session", "request"] as const);
const ROOT_SET: ReadonlySet<string> = new Set(FACT_ROOTS);

/** Registry version participates in the effect witness. Session facts are not authority. */
export const GOVERNANCE_SESSION_INDEPENDENT_WITNESS = Object.freeze({
	session: false as const,
	exists: false as const,
	registryVersion: GOVERNANCE_FACT_REGISTRY_VERSION,
});

/** Every Core fact root. Paths outside this list are unknown roots. */
export const GOVERNANCE_SESSION_FACT_ROOTS = FACT_ROOTS;

export const GOVERNANCE_SESSION_FACT_REGISTRY = Object.freeze({
	version: GOVERNANCE_FACT_REGISTRY_VERSION,
	roots: FACT_ROOTS,
	identityPrefix: "subject",
	resourcePrefix: "resource",
	durableContext: GOVERNANCE_DURABLE_CONTEXT_NAMES,
	unsupportedPrefixes: Object.freeze([
		"session",
		"request",
		"context.session",
		"context.request",
	] as const),
	witness: GOVERNANCE_SESSION_INDEPENDENT_WITNESS,
});

const DROPPED_ATTRIBUTE = new Set(["session", "request", "eligible", "allowed", "authorized"]);
const AUTHORITIES = new WeakSet<object>();

export type GovernanceFactProjection = "complete" | "incomplete" | "absent";

export interface GovernanceFactAuthority {
	readonly version: typeof GOVERNANCE_FACT_REGISTRY_VERSION;
	/** Complete only for the party ref fields subject.type and subject.id. */
	readonly identity: GovernanceFactProjection;
	/** Complete only when resourceAttributes is the object passed to Core for this resource. */
	readonly resource: GovernanceFactProjection;
	/**
	 * "tenant" means context.tenant.id is present on context. "sharing" means
	 * context.sharing.revision is present on context. The name is not a prefix.
	 */
	readonly durableContext: readonly string[];
	/** Attribute object Core receives when resource is complete. Empty otherwise. */
	readonly resourceAttributes: Readonly<Record<string, unknown>>;
	/** Exact context object the seal bind passes to Core. Only registered leaves are present. */
	readonly context: Readonly<{
		readonly tenant?: Readonly<{ readonly id: string }>;
		readonly sharing?: Readonly<{ readonly revision: string }>;
	}>;
}

/** One Core operation, the resource type and action of a type:action permission. */
export interface GovernanceOperationTuple {
	readonly type: string;
	readonly action: string;
}

/**
 * Sources GovernanceSqlPort.factSources must return from the request transaction.
 * The owner does not evaluate the policy. governanceCommandFactProof does.
 * Return "unavailable" when the policy or role map cannot be read. Do not read a live session.
 * Do not mark a partial or caller-supplied projection complete.
 *
 * policy: the compiled tenant policy Core will use at seal.
 * authority: the object from createGovernanceFactAuthority for this transaction.
 * identity "complete" only when Core receives the party ref {type, id} and no other subject
 * attributes. An assignment-table read or an eligibility result is not that projection.
 * resource "complete" only when resourceAttributes is the attribute object Core receives.
 * Only paths present in that object are fenced.
 * durableContext lists "tenant" only together with tenantId, bound as context.tenant.id.
 * It lists "sharing" only together with sharingRevision, bound as context.sharing.revision.
 * No other field under those names is fenced. A missing leaf stays unavailable.
 * managementPermission: a concrete type:action permission.
 * grantRole, changeRole and revokeMember use management.members.
 * transferOwnership uses management.ownership.
 * boundRoles: policy role names after the member-role map.
 * grantRole binds the granted role.
 * changeRole binds the next role and the current role.
 * revokeMember binds the current role.
 * transferOwnership binds the ownership role, and the former-owner role when sharingRoles
 * contains one. sharingRoles is empty when the former owner is not assigned a member role;
 * the ownership role is still required.
 * An unmapped sharingRoles entry is "unavailable", except the current role of changeRole or
 * revokeMember when it is a custom role that no longer resolves: governanceBoundPolicyRoles omits
 * it, and only the current owner's authority can then complete the command.
 *
 * Pass that same authority as GovernanceSealFacts.factAuthority when the transaction builds
 * seal evidence. Seal runs this proof for counted parties, sponsors, consenters and every
 * target binding. A missing fence leaves identity, resource and durable context incomplete.
 */
export type GovernanceFactProofPhase = "request" | "seal";

export interface GovernanceFactSourceQuery {
	readonly tenantId: string;
	/** Payload resource type. A source for a different type is unavailable and is not read. */
	readonly resourceType: string;
	readonly resourceId: string;
	readonly command: "grantRole" | "changeRole" | "revokeMember" | "transferOwnership";
	/** Sharing role names from the command. Policy role names are boundRoles on the result. */
	readonly sharingRoles: readonly string[];
	/** Roles whose allows are prospective and therefore subject to field ceilings. */
	readonly fieldSharingRoles?: readonly string[];
	/**
	 * `"request"` checks fact-class support without reading the target resource so filing a
	 * request cannot disclose whether the resource exists. `"seal"` (the default) requires the
	 * concrete resource attributes and live sharing revision bound in this transaction.
	 */
	readonly phase?: GovernanceFactProofPhase;
}

export interface GovernanceFactSourceAttachment {
	readonly policy: RolebookPolicy;
	readonly authority: GovernanceFactAuthority;
	readonly managementPermission: string;
	readonly boundRoles: readonly string[];
	readonly fieldRoles?: readonly string[];
}

export type GovernanceFactClassification =
	| { readonly kind: "identity" }
	| { readonly kind: "resource" }
	| { readonly kind: "durable-context"; readonly name: string }
	| { readonly kind: "session" }
	| { readonly kind: "request" }
	| { readonly kind: "unknown" }
	| { readonly kind: "unregistered" }
	| { readonly kind: "ambiguous" };

function isProjection(value: string): value is GovernanceFactProjection {
	return value === "complete" || value === "incomplete" || value === "absent";
}

function isSegment(value: string): boolean {
	if (value.length === 0 || value === "*") return false;
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 32 || code === 127) return false;
	}
	return true;
}

/** Immutable per-transaction fence. A hand-built object is not authority. */
export function createGovernanceFactAuthority(input: {
	readonly identity: GovernanceFactProjection;
	readonly resource: GovernanceFactProjection;
	readonly durableContext?: readonly string[];
	readonly resourceAttributes?: Readonly<Record<string, unknown>>;
	readonly tenantId?: string;
	readonly sharingRevision?: string;
}): GovernanceFactAuthority | "unavailable" {
	if (input === null || typeof input !== "object") return "unavailable";
	if (!isProjection(input.identity) || !isProjection(input.resource)) return "unavailable";
	const names = input.durableContext ?? [];
	if (!Array.isArray(names)) return "unavailable";
	const durableContext: string[] = [];
	for (const name of names) {
		if (typeof name !== "string" || !DURABLE_CONTEXT_NAMES.has(name)) return "unavailable";
		if (durableContext.includes(name)) return "unavailable";
		durableContext.push(name);
	}
	const tenantLeaf = registeredLeaf(durableContext.includes("tenant"), input.tenantId);
	if (!tenantLeaf.ok) return "unavailable";
	const sharingLeaf = registeredLeaf(durableContext.includes("sharing"), input.sharingRevision);
	if (!sharingLeaf.ok) return "unavailable";
	const resourceAttributes = resourceBag(input.resource === "complete", input.resourceAttributes);
	if (resourceAttributes === "unavailable") return "unavailable";
	const context: {
		tenant?: { readonly id: string };
		sharing?: { readonly revision: string };
	} = {};
	if (tenantLeaf.value !== undefined) context.tenant = Object.freeze({ id: tenantLeaf.value });
	if (sharingLeaf.value !== undefined)
		context.sharing = Object.freeze({ revision: sharingLeaf.value });
	const authority: GovernanceFactAuthority = Object.freeze({
		version: GOVERNANCE_FACT_REGISTRY_VERSION,
		identity: input.identity,
		resource: input.resource,
		durableContext: Object.freeze(durableContext),
		resourceAttributes,
		context: Object.freeze(context),
	});
	AUTHORITIES.add(authority);
	return authority;
}

function brandedAuthority(authority: GovernanceFactAuthority): boolean {
	return (
		authority !== null &&
		typeof authority === "object" &&
		AUTHORITIES.has(authority) &&
		authority.version === GOVERNANCE_FACT_REGISTRY_VERSION &&
		authority.version === GOVERNANCE_SESSION_INDEPENDENT_WITNESS.registryVersion &&
		GOVERNANCE_SESSION_INDEPENDENT_WITNESS.session === false &&
		GOVERNANCE_SESSION_INDEPENDENT_WITNESS.exists === false
	);
}

/** Classify one fact path. Two classes, or a class that is not fenced, cannot authorize. */
export function classifyGovernanceFactPath(path: string): GovernanceFactClassification {
	if (typeof path !== "string") return { kind: "unknown" };
	const segments = path.split(".");
	if (segments.some((part) => !isSegment(part))) return { kind: "unknown" };
	const root = segments[0];
	if (root === undefined || !ROOT_SET.has(root)) return { kind: "unknown" };
	const kinds = new Set<string>();
	let durableName: string | undefined;
	let unregistered = false;
	if (root === "subject") kinds.add("identity");
	else if (root === "resource") kinds.add("resource");
	else if (root === "session") kinds.add("session");
	else if (root === "request") kinds.add("request");
	else {
		const name = segments[1];
		if (name === "session") kinds.add("session");
		else if (name === "request") kinds.add("request");
		else if (name !== undefined && DURABLE_CONTEXT_NAMES.has(name)) {
			kinds.add("durable-context");
			durableName = name;
		} else unregistered = true;
	}
	if (segments.includes("session")) kinds.add("session");
	if (segments.includes("request")) kinds.add("request");
	if (kinds.size > 1) return { kind: "ambiguous" };
	if (kinds.size === 1) {
		const kind = kinds.values().next().value;
		if (kind === "durable-context" && durableName !== undefined)
			return { kind: "durable-context", name: durableName };
		if (kind === "identity" || kind === "resource" || kind === "session" || kind === "request")
			return { kind };
	}
	return unregistered ? { kind: "unregistered" } : { kind: "unknown" };
}

const CONTEXT_FIELD: Readonly<Record<string, string>> = Object.freeze({
	tenant: "id",
	sharing: "revision",
});

function registeredLeaf(
	listed: boolean,
	value: unknown,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
	if (!listed) {
		if (value !== undefined) return { ok: false };
		return { ok: true, value: undefined };
	}
	if (typeof value !== "string" || value.length === 0) return { ok: false };
	return { ok: true, value };
}

function resourceBag(
	complete: boolean,
	value: unknown,
): Readonly<Record<string, unknown>> | "unavailable" {
	if (value !== undefined) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return "unavailable";
	}
	const filtered = Object.freeze(
		governanceSessionFreeAttributes(
			value === undefined ? undefined : (value as Readonly<Record<string, unknown>>),
		),
	);
	if (!complete && Object.keys(filtered).length > 0) return "unavailable";
	return filtered;
}

function contextLeafBound(path: string, context: GovernanceFactAuthority["context"]): boolean {
	const segments = path.split(".");
	if (segments.length !== 3 || segments[0] !== "context") return false;
	const name = segments[1];
	const field = segments[2];
	if (name === undefined || field === undefined || CONTEXT_FIELD[name] !== field) return false;
	if (name === "tenant") return context.tenant !== undefined && context.tenant.id.length > 0;
	if (name === "sharing")
		return context.sharing !== undefined && context.sharing.revision.length > 0;
	return false;
}

function resourcePathBound(path: string, attributes: Readonly<Record<string, unknown>>): boolean {
	const segments = path.split(".");
	if (segments.length < 2 || segments[0] !== "resource") return false;
	let current: unknown = attributes;
	for (let index = 1; index < segments.length; index += 1) {
		const segment = segments[index];
		if (segment === undefined) return false;
		if (current === null || typeof current !== "object" || Array.isArray(current)) return false;
		if (!Object.hasOwn(current, segment)) return false;
		current = (current as Record<string, unknown>)[segment];
	}
	return true;
}

function pathFenced(
	path: string,
	authority: GovernanceFactAuthority,
	phase: GovernanceFactProofPhase = "seal",
): boolean {
	const classification = classifyGovernanceFactPath(path);
	if (classification.kind === "identity")
		return authority.identity === "complete" && (path === "subject.type" || path === "subject.id");
	if (classification.kind === "resource") {
		if (phase === "request") {
			const segments = path.split(".");
			const first = segments[1];
			return segments.length >= 2 && first !== undefined && !DROPPED_ATTRIBUTE.has(first);
		}
		return (
			authority.resource === "complete" && resourcePathBound(path, authority.resourceAttributes)
		);
	}
	if (classification.kind === "durable-context") {
		if (phase === "request" && classification.name === "sharing")
			return path === "context.sharing.revision";
		return (
			authority.durableContext.includes(classification.name) &&
			contextLeafBound(path, authority.context)
		);
	}
	return false;
}

/** True when a path carries a session segment under any root. */
export function governanceSessionFactPath(path: string): boolean {
	if (typeof path !== "string") return false;
	if (path.split(".").includes("session")) return true;
	return classifyGovernanceFactPath(path).kind === "session";
}

function parsePermission(permission: string): GovernanceOperationTuple | undefined {
	if (typeof permission !== "string") return undefined;
	const separator = permission.indexOf(":");
	if (separator <= 0 || permission.indexOf(":", separator + 1) !== -1) return undefined;
	const type = permission.slice(0, separator);
	const action = permission.slice(separator + 1);
	if (!isSegment(type)) return undefined;
	if (action !== "*" && !isSegment(action)) return undefined;
	return { type, action };
}

function ruleMatches(permission: string, tuple: GovernanceOperationTuple): boolean {
	const parsed = parsePermission(permission);
	if (!parsed || parsed.type !== tuple.type) return false;
	return parsed.action === tuple.action || parsed.action === "*" || tuple.action === "*";
}

function validTuple(tuple: GovernanceOperationTuple): boolean {
	if (tuple === null || typeof tuple !== "object") return false;
	if (typeof tuple.type !== "string" || typeof tuple.action !== "string") return false;
	if (!isSegment(tuple.type)) return false;
	return tuple.action === "*" || isSegment(tuple.action);
}

function resourceActions(policy: RolebookPolicy, type: string): readonly string[] | undefined {
	const resources: unknown = policy.resources;
	if (resources === null || typeof resources !== "object" || !Object.hasOwn(resources, type))
		return undefined;
	const definition = (resources as Record<string, unknown>)[type];
	if (definition === null || typeof definition !== "object") return undefined;
	const actions = (definition as { readonly actions?: unknown }).actions;
	if (!Array.isArray(actions) || actions.length === 0) return undefined;
	const names: string[] = [];
	for (const action of actions) {
		if (typeof action !== "string" || !isSegment(action)) return undefined;
		names.push(action);
	}
	return names;
}

function pushTuple(
	target: GovernanceOperationTuple[],
	seen: Set<string>,
	tuple: GovernanceOperationTuple,
): void {
	const key = tuple.type + String.fromCharCode(0) + tuple.action;
	if (seen.has(key)) return;
	seen.add(key);
	target.push(Object.freeze({ type: tuple.type, action: tuple.action }));
}

/** Bound role lists whose command removes a role that has no policy role in this transaction. */
const REMOVES_UNRESOLVED_ROLE = new WeakSet<readonly string[]>();

/**
 * Marks a bound role list whose command also removes a custom role the tenant no longer has or
 * that no longer compiles. That role has no rules to walk, so the list omits it and may be empty.
 * The mark is on this array only: an empty list without it stays unavailable.
 */
export function governanceOmitUnresolvedRole(boundRoles: readonly string[]): readonly string[] {
	REMOVES_UNRESOLVED_ROLE.add(boundRoles);
	return boundRoles;
}

/**
 * Concrete tuples for one Core decision: the management permission, plus every permission of
 * each bound role, so a target role cannot hide outside that permission.
 */
export function governanceOperationTuples(input: {
	readonly policy: RolebookPolicy;
	readonly managementPermissions: readonly string[];
	readonly boundRoles: readonly string[];
}): readonly GovernanceOperationTuple[] | "unavailable" {
	if (
		input === null ||
		typeof input !== "object" ||
		!Array.isArray(input.managementPermissions) ||
		!Array.isArray(input.boundRoles) ||
		input.managementPermissions.length === 0 ||
		(input.boundRoles.length === 0 && !REMOVES_UNRESOLVED_ROLE.has(input.boundRoles))
	)
		return "unavailable";
	const tuples: GovernanceOperationTuple[] = [];
	const seen = new Set<string>();
	for (const permission of input.managementPermissions) {
		const parsed = parsePermission(permission);
		if (!parsed || parsed.action === "*") return "unavailable";
		pushTuple(tuples, seen, parsed);
	}
	for (const roleName of input.boundRoles) {
		if (typeof roleName !== "string" || roleName.length === 0) return "unavailable";
		const rules = effectiveRules(input.policy, roleName);
		if (!rules) return "unavailable";
		for (const rule of rules) {
			if (rule === null || typeof rule !== "object" || typeof rule.permission !== "string")
				return "unavailable";
			const parsed = parsePermission(rule.permission);
			if (!parsed) return "unavailable";
			if (parsed.action === "*") {
				const actions = resourceActions(input.policy, parsed.type);
				if (!actions) return "unavailable";
				for (const action of actions) pushTuple(tuples, seen, { type: parsed.type, action });
			} else pushTuple(tuples, seen, parsed);
		}
	}
	return tuples.length === 0 ? "unavailable" : Object.freeze(tuples);
}

function walkValue(value: unknown, paths: string[], seen: WeakSet<object>): "ok" | "unavailable" {
	if (value === null || typeof value !== "object") return "ok";
	if (seen.has(value)) return "unavailable";
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			if (walkValue(item, paths, seen) !== "ok") return "unavailable";
		}
		return "ok";
	}
	const record = value as Record<string, unknown>;
	if ("fact" in record) {
		if (typeof record.fact !== "string" || record.fact.length === 0) return "unavailable";
		paths.push(record.fact);
	}
	for (const key of Object.keys(record)) {
		if (key === "fact") continue;
		if (walkValue(record[key], paths, seen) !== "ok") return "unavailable";
	}
	return "ok";
}

function walkCondition(
	condition: PolicyCondition | undefined,
	paths: string[],
	seen: WeakSet<object>,
): "ok" | "unavailable" {
	if (condition === undefined) return "ok";
	if (condition === null || typeof condition !== "object" || Array.isArray(condition))
		return "unavailable";
	if (seen.has(condition)) return "unavailable";
	seen.add(condition);
	const record = condition as unknown as Record<string, unknown>;
	const logical = (["all", "any", "none", "not"] as const).filter((key) =>
		Object.hasOwn(record, key),
	);
	if (logical.length > 1) return "unavailable";
	if (logical.length === 1) {
		const key = logical[0];
		if (key === undefined) return "unavailable";
		if (key === "not") {
			if (record.not === undefined || record.not === null) return "unavailable";
			if (walkCondition(record.not as PolicyCondition, paths, seen) !== "ok") return "unavailable";
		} else {
			const list = record[key];
			if (!Array.isArray(list)) return "unavailable";
			for (const item of list) {
				if (walkCondition(item as PolicyCondition, paths, seen) !== "ok") return "unavailable";
			}
		}
		if (typeof record.fact === "string") {
			if (record.fact.length === 0) return "unavailable";
			paths.push(record.fact);
		} else if ("fact" in record) return "unavailable";
	} else if (typeof record.fact !== "string" || record.fact.length === 0) return "unavailable";
	else paths.push(record.fact);
	if ("operator" in record && record.operator !== undefined && typeof record.operator !== "string")
		return "unavailable";
	for (const name of Object.keys(record)) {
		if (
			name === "fact" ||
			name === "operator" ||
			name === "all" ||
			name === "any" ||
			name === "none" ||
			name === "not"
		)
			continue;
		if (walkValue(record[name], paths, seen) !== "ok") return "unavailable";
	}
	return "ok";
}

function pathsSupported(
	rules: readonly PolicyRule[],
	authority: GovernanceFactAuthority,
	phase: GovernanceFactProofPhase = "seal",
): "ok" | "unavailable" {
	for (const rule of rules) {
		if (rule === null || typeof rule !== "object") return "unavailable";
		if (rule.effect !== "allow" && rule.effect !== "deny") return "unavailable";
		const paths: string[] = [];
		if (walkCondition(rule.where, paths, new WeakSet()) !== "ok") return "unavailable";
		for (const path of paths) {
			if (!pathFenced(path, authority, phase)) return "unavailable";
		}
	}
	return "ok";
}

function matchesOperation(
	rule: PolicyRule,
	tuples: readonly GovernanceOperationTuple[],
): rule is PolicyRule & { readonly permission: string } {
	return (
		rule !== null &&
		typeof rule === "object" &&
		typeof rule.permission === "string" &&
		tuples.some((tuple) => ruleMatches(rule.permission, tuple))
	);
}

function fieldCeiling(
	rules: readonly PolicyRule[],
	tuples: readonly GovernanceOperationTuple[],
): "ok" | "unavailable" {
	const allows = rules.filter((rule) => matchesOperation(rule, tuples) && rule.effect === "allow");
	if (allows.length === 0) return "ok";
	const unrestricted = allows.some(
		(rule) => rule.where === undefined && (rule.fields === undefined || rule.fields.length === 0),
	);
	if (unrestricted) return "ok";
	if (allows.some((rule) => rule.fields !== undefined && rule.fields.length > 0))
		return "unavailable";
	return "ok";
}

/**
 * Static proof for the required operations. Roles that cannot match are ignored. Every allow
 * and deny in a matching inherited closure is walked. Empty tuples are unavailable because
 * there is nothing to prove. This does not grant access.
 */
export function sessionFactFree(
	policy: RolebookPolicy,
	tuples: readonly GovernanceOperationTuple[],
	authority: GovernanceFactAuthority,
	phase: GovernanceFactProofPhase = "seal",
): "ok" | "unavailable" {
	if (!brandedAuthority(authority) || !Array.isArray(tuples) || tuples.length === 0)
		return "unavailable";
	if (phase !== "request" && phase !== "seal") return "unavailable";
	for (const tuple of tuples) {
		if (!validTuple(tuple)) return "unavailable";
	}
	const roles: unknown =
		policy === null || typeof policy !== "object"
			? undefined
			: (policy as { roles?: unknown }).roles;
	if (roles === null || typeof roles !== "object") return "unavailable";
	for (const name of Object.keys(roles)) {
		const rules = effectiveRules(policy, name);
		if (!rules) return "unavailable";
		if (
			!rules.some(
				(rule) =>
					rule !== null &&
					typeof rule === "object" &&
					tuples.some((tuple) => ruleMatches(rule.permission, tuple)),
			)
		)
			continue;
		if (pathsSupported(rules, authority, phase) !== "ok") return "unavailable";
	}
	return "ok";
}

/**
 * Fact proof plus field coverage for the named roles. A missing role is unavailable.
 * Field limits apply only to allows that match this operation, so an unrelated field-limited
 * role does not fail the gate. A matching field-limited allow is not excused by an unrestricted
 * allow on a different permission. Denies and unknown paths are still walked for every role
 * that matches the operation. An unrestricted allow does not hide a session, request, or
 * unknown path.
 */
export function governanceSessionFactGate(
	policy: RolebookPolicy,
	boundRoles: readonly string[],
	tuples: readonly GovernanceOperationTuple[],
	authority: GovernanceFactAuthority,
	fieldRoles: readonly string[] = boundRoles,
	phase: GovernanceFactProofPhase = "seal",
): "ok" | "unavailable" {
	if (sessionFactFree(policy, tuples, authority, phase) !== "ok") return "unavailable";
	if (!Array.isArray(boundRoles) || !Array.isArray(fieldRoles)) return "unavailable";
	for (const name of fieldRoles) {
		if (typeof name !== "string" || name.length === 0) return "unavailable";
		const rules = effectiveRules(policy, name);
		if (!rules) return "unavailable";
		if (fieldCeiling(rules, tuples) !== "ok") return "unavailable";
	}
	return "ok";
}

/** Retired lookup. It does not answer exists:false, so an unsupported path cannot become an allow. */
export function governanceSessionFactFree(path: string): "unavailable" {
	classifyGovernanceFactPath(path);
	return "unavailable";
}

/** Issuance and seal proof. The owner supplies the attachment. */
export function governanceCommandFactProof(
	input: GovernanceFactSourceAttachment,
	phase: GovernanceFactProofPhase = "seal",
): "ok" | "unavailable" {
	if (input === null || typeof input !== "object") return "unavailable";
	if (typeof input.managementPermission !== "string" || !Array.isArray(input.boundRoles))
		return "unavailable";
	const tuples = governanceOperationTuples({
		policy: input.policy,
		managementPermissions: [input.managementPermission],
		boundRoles: input.boundRoles,
	});
	if (tuples === "unavailable") return "unavailable";
	if (sessionFactFree(input.policy, tuples, input.authority, phase) !== "ok") return "unavailable";
	return governanceSessionFactGate(
		input.policy,
		input.boundRoles,
		tuples,
		input.authority,
		input.fieldRoles ?? input.boundRoles,
		phase,
	);
}

/**
 * Attribute bag passed to Core. Session keys, request keys and caller status flags are omitted.
 * Other own data properties are copied.
 */
export function governanceSessionFreeAttributes(
	value: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
	if (value === undefined) return {};
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		if (DROPPED_ATTRIBUTE.has(key) || governanceSessionFactPath(key)) continue;
		if (key.includes(".")) {
			const classification = classifyGovernanceFactPath(key);
			if (
				classification.kind === "session" ||
				classification.kind === "request" ||
				classification.kind === "ambiguous"
			)
				continue;
		}
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor)) continue;
		copy[key] = descriptor.value;
	}
	return copy;
}
