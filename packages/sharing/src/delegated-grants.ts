/**
 * ROLEBOOK-76 grant algebra: capture, issuance, narrowing, revocation authority, chain validation
 * and tuple coverage, plus the stable outcome lookup key and intent digest. Pure: no I/O, no clock.
 * Callers pass the instant read inside their authority transaction and rows they locked there.
 *
 * Results carry an internal `reason` for tests and operator diagnostics only; public surfaces map
 * them to the fixed `DelegatedPublicCode` set.
 */
import { createHash, randomUUID } from "node:crypto";
import { canonicalValueJson, type ResourceRef, type RolebookPolicy } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import {
	DELEGATED_PROFILES,
	DELEGATION_GRANT_MODES,
	DELEGATION_LIMITS,
	profileMode,
	type DelegatedDispatch,
	type DelegatedProfile,
	type DelegationAnchor,
	type DelegationFieldBound,
	type DelegationGrantBounds,
	type DelegationOperationBound,
	type DelegationGrantMode,
	type DelegationGrantRecord,
	type DelegationTuple,
	type DelegationWitness,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";

const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_INSTANT = 8_640_000_000_000_000;

function plain(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Own enumerable data properties only, exactly the allowed keys (optional ones may be absent). */
function exactKeys(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): value is Record<string, unknown> {
	if (!plain(value)) return false;
	const keys = Reflect.ownKeys(value);
	for (const key of keys) {
		if (typeof key !== "string") return false;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return false;
		if (!required.includes(key) && !optional.includes(key)) return false;
	}
	return required.every((key) => Object.hasOwn(value, key));
}

function denseArray(value: unknown, max: number): value is readonly unknown[] {
	if (!Array.isArray(value) || value.length > max) return false;
	for (let index = 0; index < value.length; index += 1)
		if (!Object.hasOwn(value, index)) return false;
	return true;
}

function validRef(value: unknown): value is ResourceRef {
	return exactKeys(value, ["type", "id"]) && validOpaqueId(value.type) && validOpaqueId(value.id);
}

function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

function refKey(ref: ResourceRef): string {
	return canonicalValueJson([ref.type, ref.id]);
}

function validInstant(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_INSTANT
	);
}

/** A concrete `type:action` permission over safe names; never a wildcard. */
export function concretePermission(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const parts = value.split(":");
	return parts.length === 2 && SAFE_NAME.test(parts[0] ?? "") && SAFE_NAME.test(parts[1] ?? "");
}

/** A concrete dotted field path; pattern segments (`*`, `**`) are not bounds. */
export function concreteField(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 512) return false;
	const segments = value.split(".");
	return segments.length <= 16 && segments.every((segment) => SAFE_NAME.test(segment));
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function anchorKey(anchor: DelegationAnchor): string {
	return canonicalValueJson([
		anchor.resource.type,
		anchor.resource.id,
		anchor.incarnationId,
		anchor.appliesTo,
	]);
}

function sortedUnique<T>(values: readonly T[], key: (value: T) => string): T[] | undefined {
	const seen = new Map<string, T>();
	for (const value of values) {
		const k = key(value);
		if (seen.has(k)) return undefined;
		seen.set(k, value);
	}
	return [...seen.entries()].sort(([a], [b]) => compareText(a, b)).map(([, value]) => value);
}

export type GrantFailure = {
	readonly ok: false;
	readonly code: "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE";
	readonly reason: string;
};
const fail = (code: GrantFailure["code"], reason: string): GrantFailure =>
	Object.freeze({ ok: false as const, code, reason });

/** One factory-owned delegable operation: a closed profile with one concrete permission. */
export interface DelegableOperation {
	readonly profile: DelegatedProfile;
	readonly permission: string;
}

/** The closed configuration a grant model enforces at issuance and resolution. */
export interface DelegationGrantModelOptions {
	/** Profile/permission pairs that may ever be delegated. Closed and immutable per factory. */
	readonly delegableOperations: readonly DelegableOperation[];
}

export interface DelegationGrantModel {
	/** Frozen canonical `profile permission` keys of the configured delegable set. */
	readonly delegableOperations: readonly string[];
	/** Returns `true` iff `(profile, permission)` belongs to this model's private delegable set. */
	isDelegable(profile: DelegatedProfile, permission: string): boolean;
	captureBounds(
		value: unknown,
		policy: RolebookPolicy,
	): { readonly ok: true; readonly bounds: DelegationGrantBounds } | GrantFailure;
	issueRoot(input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly request: unknown;
		readonly policy: RolebookPolicy;
		readonly now: number;
	}): { readonly ok: true; readonly grant: DelegationGrantRecord } | GrantFailure;
	issueChild(input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly root: DelegationGrantRecord;
		readonly parent: DelegationGrantRecord;
		readonly request: unknown;
		readonly policy: RolebookPolicy;
		readonly now: number;
	}): { readonly ok: true; readonly grant: DelegationGrantRecord } | GrantFailure;
	planNarrowing(input: {
		readonly actor: ResourceRef;
		readonly chain: readonly DelegationGrantRecord[];
		readonly expectedRevision: number;
		readonly request: unknown;
		readonly policy: RolebookPolicy;
		readonly now: number;
	}):
		| {
				readonly ok: true;
				readonly grant: DelegationGrantRecord;
				/** Depth threshold: every descendant with `depth > revokeDepthAbove` must be revoked. */
				readonly revokeDepthAbove: number | undefined;
		  }
		| GrantFailure
		| { readonly ok: false; readonly code: "CONFLICT"; readonly reason: string };
	mayRevoke(actor: ResourceRef, chain: readonly DelegationGrantRecord[]): boolean;
}

function canonicalBounds(raw: unknown): ReturnType<DelegationGrantModel["captureBounds"]> {
	// One-shot capture: only the frozen copy is validated and used.
	const value = captureUntrusted(raw);
	if (
		!exactKeys(value, ["operations", "modes", "anchors", "notBefore", "expiresAt"]) ||
		!denseArray(value.operations, DELEGATION_LIMITS.maxOperations) ||
		!denseArray(value.modes, DELEGATION_GRANT_MODES.length) ||
		!denseArray(value.anchors, DELEGATION_LIMITS.maxAnchors) ||
		value.operations.length === 0 ||
		value.modes.length === 0 ||
		value.anchors.length === 0 ||
		!value.modes.every(
			(mode) =>
				typeof mode === "string" && (DELEGATION_GRANT_MODES as readonly string[]).includes(mode),
		) ||
		!validInstant(value.notBefore) ||
		!validInstant(value.expiresAt) ||
		value.notBefore >= value.expiresAt
	)
		return fail("INVALID_REQUEST", "malformed_bounds");
	const capturedOperations = value.operations.map(captureOperation);
	const modes = sortedUnique(value.modes as DelegationGrantMode[], (mode) => mode);
	const captured = value.anchors.map(captureAnchor);
	if (
		!modes ||
		capturedOperations.some((op) => op === undefined) ||
		captured.some((anchor) => anchor === undefined)
	)
		return fail("INVALID_REQUEST", "malformed_bounds");
	const operations = sortedUnique(capturedOperations as DelegationOperationBound[], operationKey);
	const anchors = sortedUnique(captured as DelegationAnchor[], anchorKey);
	if (!operations || !anchors) return fail("INVALID_REQUEST", "malformed_bounds");
	for (const operation of operations)
		if (!modes.includes(profileMode(operation.profile)))
			return fail("INVALID_REQUEST", "malformed_bounds");
	return Object.freeze({
		ok: true as const,
		bounds: Object.freeze({
			operations: Object.freeze(operations),
			modes: Object.freeze(modes),
			anchors: Object.freeze(anchors),
			notBefore: value.notBefore,
			expiresAt: value.expiresAt,
		}),
	});
}

/** Structural capture for keyed issuance. Replay identity is independent of current policy. */
export function canonicalIssueRequest(raw: unknown, child: boolean) {
	if (
		!exactKeys(
			raw,
			child ? ["delegate", "bounds"] : ["delegate", "bounds", "audience", "maxOnwardHops"],
		) ||
		!validRef(raw.delegate) ||
		(!child &&
			(!validOpaqueId(raw.audience) || (raw.maxOnwardHops !== 0 && raw.maxOnwardHops !== 1)))
	)
		return fail("INVALID_REQUEST", "malformed_request");
	const result = canonicalBounds(raw.bounds);
	if (!result.ok) return result;
	return { ok: true as const, request: { ...raw, bounds: result.bounds } };
}

function captureFieldBound(value: unknown): DelegationFieldBound | undefined {
	if (!exactKeys(value, ["resourceWide"], ["exact"])) return undefined;
	const fields = Object.hasOwn(value, "exact") ? value.exact : [];
	if (
		typeof value.resourceWide !== "boolean" ||
		!denseArray(fields, DELEGATION_LIMITS.maxFields) ||
		!fields.every(concreteField) ||
		(!value.resourceWide && fields.length === 0)
	)
		return undefined;
	const exact = sortedUnique(fields as string[], (field) => field);
	return exact
		? Object.freeze({ resourceWide: value.resourceWide, exact: Object.freeze(exact) })
		: undefined;
}

const operationKey = (op: { readonly profile: string; readonly permission: string }): string =>
	`${op.profile} ${op.permission}`;

function validProfile(value: unknown): value is DelegatedProfile {
	return typeof value === "string" && (DELEGATED_PROFILES as readonly string[]).includes(value);
}

function captureOperation(value: unknown): DelegationOperationBound | undefined {
	if (
		!exactKeys(value, ["profile", "permission", "fields"]) ||
		!validProfile(value.profile) ||
		!concretePermission(value.permission)
	)
		return undefined;
	const fields = captureFieldBound(value.fields);
	return fields
		? Object.freeze({ profile: value.profile, permission: value.permission, fields })
		: undefined;
}

function captureAnchor(value: unknown): DelegationAnchor | undefined {
	if (
		!exactKeys(value, ["resource", "incarnationId", "appliesTo"]) ||
		!validRef(value.resource) ||
		!validOpaqueId(value.incarnationId) ||
		(value.appliesTo !== "self" && value.appliesTo !== "descendants")
	)
		return undefined;
	return Object.freeze({
		resource: Object.freeze({ type: value.resource.type, id: value.resource.id }),
		incarnationId: value.incarnationId,
		appliesTo: value.appliesTo,
	});
}

/** The declared ancestor types of `type`, nearest first. Recursive types include themselves. */
function ancestorTypes(policy: RolebookPolicy, type: string): readonly string[] | undefined {
	const definitions = policy.resources;
	if (!Object.hasOwn(definitions, type)) return undefined;
	const chain: string[] = definitions[type]?.recursive === true ? [type] : [];
	for (let parent = definitions[type]?.parent; parent !== undefined;) {
		if (!Object.hasOwn(definitions, parent) || chain.includes(parent) || parent === type)
			return undefined;
		chain.push(parent);
		parent = definitions[parent]?.parent;
	}
	return chain;
}

function policyDeclares(policy: RolebookPolicy, permission: string): boolean {
	const [type, action] = permission.split(":") as [string, string];
	return (
		Object.hasOwn(policy.resources, type) &&
		(policy.resources[type]?.actions ?? []).includes(action)
	);
}

/** Whether an anchor can ever cover a tuple of `type` under `policy`. */
function anchorServes(policy: RolebookPolicy, anchor: DelegationAnchor, type: string): boolean {
	if (anchor.resource.type === type) return true;
	if (anchor.appliesTo !== "descendants") return false;
	return (ancestorTypes(policy, type) ?? []).includes(anchor.resource.type);
}

function subset<T>(child: readonly T[], parent: readonly T[], key: (value: T) => string): boolean {
	const allowed = new Set(parent.map(key));
	return child.every((value) => allowed.has(key(value)));
}

/** Child anchor ⊆ parent anchor without hierarchy evidence: identical, or `self` of a `descendants` anchor. */
function anchorWithin(child: DelegationAnchor, parent: DelegationAnchor): boolean {
	return (
		sameRef(child.resource, parent.resource) &&
		child.incarnationId === parent.incarnationId &&
		(child.appliesTo === parent.appliesTo || parent.appliesTo === "descendants")
	);
}

function fieldsWithin(child: DelegationFieldBound, parent: DelegationFieldBound): boolean {
	return (
		(!child.resourceWide || parent.resourceWide) && subset(child.exact, parent.exact, (f) => f)
	);
}

/** Non-widening: equality is valid attenuation. */
export function boundsWithin(child: DelegationGrantBounds, parent: DelegationGrantBounds): boolean {
	return (
		child.operations.every((op) =>
			parent.operations.some(
				(p) => operationKey(p) === operationKey(op) && fieldsWithin(op.fields, p.fields),
			),
		) &&
		subset(child.modes, parent.modes, (mode) => mode) &&
		child.anchors.every((anchor) => parent.anchors.some((p) => anchorWithin(anchor, p))) &&
		child.notBefore >= parent.notBefore &&
		child.expiresAt <= parent.expiresAt
	);
}

function freezeRecord(record: DelegationGrantRecord): DelegationGrantRecord {
	return Object.freeze({
		...record,
		rootSubject: Object.freeze({ ...record.rootSubject }),
		issuer: Object.freeze({ ...record.issuer }),
		delegate: Object.freeze({ ...record.delegate }),
	});
}

export function createDelegationGrantModel(
	options: DelegationGrantModelOptions,
): DelegationGrantModel {
	if (
		!exactKeys(options, ["delegableOperations"]) ||
		!denseArray(options.delegableOperations, 256) ||
		options.delegableOperations.length === 0 ||
		!options.delegableOperations.every(
			(op) =>
				exactKeys(op, ["profile", "permission"]) &&
				validProfile(op.profile) &&
				concretePermission(op.permission),
		)
	)
		throw new TypeError("Invalid delegation grant model options");
	const delegable = new Set<string>(
		(options.delegableOperations as readonly DelegableOperation[]).map(operationKey),
	);
	if (delegable.size !== options.delegableOperations.length)
		throw new TypeError("Invalid delegation grant model options");
	const delegableList: readonly string[] = Object.freeze([...delegable].sort(compareText));
	const isDelegable: DelegationGrantModel["isDelegable"] = (profile, permission) =>
		validProfile(profile) &&
		concretePermission(permission) &&
		delegable.has(operationKey({ profile, permission }));

	const captureBounds: DelegationGrantModel["captureBounds"] = (raw, policy) => {
		const result = canonicalBounds(raw);
		if (!result.ok) return result;
		const { operations, anchors } = result.bounds;
		for (const operation of operations) {
			if (!delegable.has(operationKey(operation)) || !policyDeclares(policy, operation.permission))
				return fail("REFUSED", "operation_not_delegable");
		}
		const types = new Set(operations.map((op) => op.permission.split(":")[0] as string));
		for (const anchor of anchors)
			if (![...types].some((type) => anchorServes(policy, anchor, type)))
				return fail("REFUSED", "anchor_type");
		return result;
	};

	const issueRoot: DelegationGrantModel["issueRoot"] = (input) => {
		const request = captureUntrusted(input.request);
		const actor = captureUntrusted(input.actor);
		const { tenantId, now, policy } = input;
		if (
			!validOpaqueId(tenantId) ||
			!validRef(actor) ||
			!validInstant(now) ||
			!exactKeys(request, ["delegate", "audience", "bounds", "maxOnwardHops"]) ||
			!validRef(request.delegate) ||
			!validOpaqueId(request.audience) ||
			(request.maxOnwardHops !== 0 && request.maxOnwardHops !== 1)
		)
			return fail("INVALID_REQUEST", "malformed_request");
		if (sameRef(request.delegate, actor)) return fail("REFUSED", "parties_not_distinct");
		const bounds = captureBounds(request.bounds, policy);
		if (!bounds.ok) return bounds;
		if (bounds.bounds.expiresAt <= now) return fail("REFUSED", "already_expired");
		const id = randomUUID();
		return Object.freeze({
			ok: true as const,
			grant: freezeRecord({
				tenantId: tenantId,
				id,
				incarnation: randomUUID(),
				rootId: id,
				parentId: null,
				rootSubject: actor,
				issuer: actor,
				delegate: request.delegate,
				audience: request.audience,
				bounds: bounds.bounds,
				maxOnwardHops: request.maxOnwardHops,
				depth: 0,
				revision: 1,
				revokedAt: null,
				createdAt: now,
			}),
		});
	};

	const issueChild: DelegationGrantModel["issueChild"] = (input) => {
		const { root, parent, tenantId, now, policy } = input;
		const request = captureUntrusted(input.request);
		const actor = captureUntrusted(input.actor);
		if (
			!validOpaqueId(tenantId) ||
			!validRef(actor) ||
			!validInstant(now) ||
			!exactKeys(request, ["delegate", "bounds"]) ||
			!validRef(request.delegate)
		)
			return fail("INVALID_REQUEST", "malformed_request");
		// The two locked rows must form a well-formed chain prefix before anything is derived from them.
		if (structuralFault(parent.id === root.id ? [root] : [root, parent], tenantId))
			return fail("UNAVAILABLE", "corrupt_chain");
		// Only the parent's delegate may issue onward; nobody mints on another's behalf.
		if (!sameRef(actor, parent.delegate)) return fail("REFUSED", "not_issuer");
		const depth = parent.depth + 1;
		if (root.maxOnwardHops === null || depth > root.maxOnwardHops) return fail("REFUSED", "hops");
		if (parent.revokedAt !== null || root.revokedAt !== null) return fail("REFUSED", "revoked");
		if (
			now < parent.bounds.notBefore ||
			now >= parent.bounds.expiresAt ||
			now < root.bounds.notBefore ||
			now >= root.bounds.expiresAt
		)
			return fail("REFUSED", "outside_validity");
		const delegate = request.delegate;
		const parties = [root.rootSubject, root.delegate, parent.delegate];
		if (parties.some((party) => sameRef(party, delegate)))
			return fail("REFUSED", "parties_not_distinct");
		const bounds = captureBounds(request.bounds, policy);
		if (!bounds.ok) return bounds;
		if (!boundsWithin(bounds.bounds, parent.bounds) || !boundsWithin(bounds.bounds, root.bounds))
			return fail("REFUSED", "widening");
		if (bounds.bounds.expiresAt <= now) return fail("REFUSED", "already_expired");
		return Object.freeze({
			ok: true as const,
			grant: freezeRecord({
				tenantId: tenantId,
				id: randomUUID(),
				incarnation: randomUUID(),
				rootId: root.id,
				parentId: parent.id,
				rootSubject: root.rootSubject,
				issuer: parent.delegate,
				delegate,
				audience: root.audience,
				bounds: bounds.bounds,
				maxOnwardHops: null,
				depth: depth as 1,
				revision: 1,
				revokedAt: null,
				createdAt: now,
			}),
		});
	};

	const planNarrowing: DelegationGrantModel["planNarrowing"] = (input) => {
		const { chain, now, policy, expectedRevision } = input;
		const request = captureUntrusted(input.request);
		const actor = captureUntrusted(input.actor);
		const target = chain.at(-1);
		const root = chain[0];
		if (
			!target ||
			!root ||
			!validRef(actor) ||
			!validInstant(now) ||
			!Number.isSafeInteger(expectedRevision) ||
			!exactKeys(request, [], ["bounds", "maxOnwardHops"]) ||
			Object.keys(request).length === 0
		)
			return fail("INVALID_REQUEST", "malformed_request");
		if (structuralFault(chain, target.tenantId)) return fail("UNAVAILABLE", "corrupt_chain");
		if (!sameRef(actor, target.issuer) && !sameRef(actor, target.rootSubject))
			return fail("REFUSED", "not_issuer");
		if (target.revokedAt !== null) return fail("REFUSED", "revoked");
		if (target.revision !== expectedRevision)
			return Object.freeze({ ok: false as const, code: "CONFLICT" as const, reason: "revision" });
		let bounds = target.bounds;
		if (Object.hasOwn(request, "bounds")) {
			const captured = captureBounds(request.bounds, policy);
			if (!captured.ok) return captured;
			if (!boundsWithin(captured.bounds, target.bounds)) return fail("REFUSED", "widening");
			bounds = captured.bounds;
		}
		let maxOnwardHops = target.maxOnwardHops;
		let revokeDepthAbove: number | undefined;
		if (Object.hasOwn(request, "maxOnwardHops")) {
			if (
				target.depth !== 0 ||
				target.maxOnwardHops === null ||
				(request.maxOnwardHops !== 0 && request.maxOnwardHops !== 1) ||
				request.maxOnwardHops > target.maxOnwardHops
			)
				return fail("REFUSED", "hops");
			maxOnwardHops = request.maxOnwardHops;
			if (maxOnwardHops < target.maxOnwardHops) revokeDepthAbove = maxOnwardHops;
		}
		if (
			canonicalValueJson(bounds) === canonicalValueJson(target.bounds) &&
			revokeDepthAbove === undefined
		)
			return fail("INVALID_REQUEST", "no_change");
		return Object.freeze({
			ok: true as const,
			grant: freezeRecord({
				...target,
				bounds,
				maxOnwardHops,
				revision: target.revision + 1,
			}),
			revokeDepthAbove,
		});
	};

	const mayRevoke: DelegationGrantModel["mayRevoke"] = (rawActor, chain) => {
		const actor = captureUntrusted(rawActor);
		const target = chain.at(-1);
		if (!target || !validRef(actor) || structuralFault(chain, target.tenantId)) return false;
		return sameRef(actor, target.issuer) || sameRef(actor, target.rootSubject);
	};

	const model: DelegationGrantModel = Object.freeze({
		delegableOperations: delegableList,
		isDelegable,
		captureBounds,
		issueRoot,
		issueChild,
		planNarrowing,
		mayRevoke,
	});
	grantModels.add(model);
	return model;
}

const grantModels = new WeakSet<DelegationGrantModel>();

/** Internal brand check so `createDelegationGrantService()` accepts only genuine grant models. */
export function isDelegationGrantModel(value: unknown): value is DelegationGrantModel {
	return (
		typeof value === "object" && value !== null && grantModels.has(value as DelegationGrantModel)
	);
}

/**
 * Structural corruption of a root-to-leaf chain: wrong shape, dangling or cyclic links, foreign
 * tenant, changed fixed relations, or non-distinct parties. Anything found here is unavailable
 * evidence, never an ordinary refusal. Returns the first fault, or `undefined` when well-formed.
 */
export function structuralFault(
	chain: readonly DelegationGrantRecord[],
	tenantId: string,
): string | undefined {
	if (chain.length === 0 || chain.length > DELEGATION_LIMITS.maxChainLength) return "length";
	const root = chain[0] as DelegationGrantRecord;
	if (
		root.parentId !== null ||
		root.id !== root.rootId ||
		root.depth !== 0 ||
		(root.maxOnwardHops !== 0 && root.maxOnwardHops !== 1) ||
		!sameRef(root.issuer, root.rootSubject)
	)
		return "root";
	const parties = new Set<string>([refKey(root.rootSubject)]);
	for (let index = 0; index < chain.length; index += 1) {
		const grant = chain[index] as DelegationGrantRecord;
		if (
			grant.tenantId !== tenantId ||
			grant.rootId !== root.id ||
			grant.audience !== root.audience ||
			!sameRef(grant.rootSubject, root.rootSubject) ||
			grant.depth !== index ||
			!Number.isSafeInteger(grant.revision) ||
			grant.revision < 1
		)
			return "relation";
		if (index > 0) {
			const parent = chain[index - 1] as DelegationGrantRecord;
			if (
				grant.parentId !== parent.id ||
				grant.maxOnwardHops !== null ||
				!sameRef(grant.issuer, parent.delegate)
			)
				return "link";
		}
		const key = refKey(grant.delegate);
		if (parties.has(key)) return "parties";
		parties.add(key);
	}
	return undefined;
}

/** Captures a delegated dispatch selector. Malformed is refused; there is no direct fallback. */
export function captureDelegatedDispatch(raw: unknown): DelegatedDispatch | undefined {
	const value = captureUntrusted(raw);
	if (
		!exactKeys(value, ["mode", "representedSubject", "actor", "grantId", "audience"]) ||
		value.mode !== "delegated" ||
		!validRef(value.representedSubject) ||
		!validRef(value.actor) ||
		!validOpaqueId(value.grantId) ||
		!validOpaqueId(value.audience)
	)
		return undefined;
	return Object.freeze({
		mode: "delegated" as const,
		representedSubject: Object.freeze({
			type: value.representedSubject.type,
			id: value.representedSubject.id,
		}),
		actor: Object.freeze({ type: value.actor.type, id: value.actor.id }),
		grantId: value.grantId,
		audience: value.audience,
	});
}

export type LeafSelection =
	| { readonly ok: true }
	| { readonly ok: false; readonly code: "REFUSED"; readonly reason: string };

/**
 * Resolver stage 2. Unknown leaf, wrong actor, wrong represented subject, wrong audience or a
 * leaf not usable in this mode all refuse identically, before any dependent row is inspected.
 * `trustedActor` is the authenticated tenant actor; the dispatch's own actor must equal it.
 * `receivingAudience` is the receiving service's trusted audience from configuration; both the
 * stored grant's audience and the caller's claimed audience must equal it.
 */
export function checkLeafSelection(
	leaf: DelegationGrantRecord | undefined,
	dispatch: DelegatedDispatch,
	rawTrustedActor: ResourceRef,
	profile: DelegatedProfile,
	receivingAudience: string,
): LeafSelection {
	const refused = (reason: string) =>
		Object.freeze({ ok: false as const, code: "REFUSED" as const, reason });
	const trustedActor = captureUntrusted(rawTrustedActor);
	if (!validRef(trustedActor) || !validRef(dispatch?.actor)) return refused("actor");
	if (!validProfile(profile)) return refused("profile");
	if (!validOpaqueId(receivingAudience)) return refused("audience");
	if (!sameRef(dispatch.actor, trustedActor)) return refused("actor");
	if (!leaf || leaf.id !== dispatch.grantId) return refused("unknown");
	if (!sameRef(leaf.delegate, trustedActor)) return refused("actor");
	if (!sameRef(leaf.rootSubject, dispatch.representedSubject)) return refused("subject");
	if (leaf.audience !== receivingAudience || dispatch.audience !== receivingAudience)
		return refused("audience");
	if (!leaf.bounds.modes.includes(profileMode(profile))) return refused("mode");
	if (!leaf.bounds.operations.some((op) => op.profile === profile)) return refused("profile");
	return Object.freeze({ ok: true as const });
}

/** Whether one grant covers one tuple under `profile`: operation, field and an exact anchor. */
export function grantCoversTuple(
	grant: DelegationGrantRecord,
	profile: DelegatedProfile,
	tuple: DelegationTuple,
): boolean {
	const [type] = tuple.permission.split(":");
	if (type !== tuple.resource.type) return false;
	const operation = grant.bounds.operations.find(
		(op) => op.profile === profile && op.permission === tuple.permission,
	);
	if (!operation) return false;
	if (
		tuple.field === undefined
			? !operation.fields.resourceWide
			: !operation.fields.exact.includes(tuple.field)
	)
		return false;
	return grant.bounds.anchors.some((anchor) => {
		if (sameRef(anchor.resource, tuple.resource) && anchor.incarnationId === tuple.incarnationId)
			return true;
		if (anchor.appliesTo !== "descendants") return false;
		return tuple.ancestry.some(
			(ancestor) =>
				ancestor.type === anchor.resource.type &&
				ancestor.id === anchor.resource.id &&
				ancestor.incarnationId === anchor.incarnationId,
		);
	});
}

/** Called only on shape-checked tuples. Field expansion can yield many tuples for one resource. */
export function withinManagedTargetLimit(
	profile: DelegatedProfile,
	tuples: readonly DelegationTuple[],
): boolean {
	if (profile !== "managed.updates") return true;
	const targets = new Set<string>();
	for (const tuple of tuples) {
		targets.add(refKey(tuple.resource));
		if (targets.size > DELEGATION_LIMITS.maxManagedUpdates) return false;
	}
	return true;
}
function validTuple(tuple: unknown): tuple is DelegationTuple {
	return (
		exactKeys(tuple, ["permission", "resource", "incarnationId", "ancestry"], ["field"]) &&
		concretePermission(tuple.permission) &&
		validRef(tuple.resource) &&
		validOpaqueId(tuple.incarnationId) &&
		denseArray(tuple.ancestry, DELEGATION_LIMITS.maxAncestry) &&
		tuple.ancestry.every(
			(a) =>
				exactKeys(a, ["type", "id", "incarnationId"]) &&
				validOpaqueId(a.type) &&
				validOpaqueId(a.id) &&
				validOpaqueId(a.incarnationId),
		) &&
		(!Object.hasOwn(tuple, "field") || concreteField(tuple.field))
	);
}

/**
 * Finite capture cap for one operation-tuple batch, derived from the DECLARED domain so a valid
 * maximum batch is never refused by capture: per tuple 1 object + permission + resource (object,
 * type, id) + incarnation + optional field + ancestry array + `maxAncestry` × (object, type, id,
 * incarnation) = 8 + 4 × 16 = 72 nodes; × `maxTuples` 256, + 1 outer array = 18,433.
 */
export const DELEGATION_TUPLE_CAPTURE_NODES =
	DELEGATION_LIMITS.maxTuples * (8 + 4 * DELEGATION_LIMITS.maxAncestry) + 1;

export type ChainValidation =
	| { readonly ok: true; readonly witness: DelegationWitness }
	| { readonly ok: false; readonly code: "REFUSED" | "UNAVAILABLE"; readonly reason: string };

/**
 * Resolver stage 3 over rows locked root-to-leaf in the authority transaction, at the seal-clock
 * instant `now`. Corruption is unavailable; revocation, time, hop budget, widening and missing
 * tuple coverage are refusals. Every link must cover every tuple.
 */
export function validateChain(input: {
	readonly tenantId: string;
	/** The factory's closed delegable set (`DelegationGrantModel.delegableOperations`). */
	readonly delegableOperations: readonly string[] | ReadonlySet<string>;
	/** The receiving service's trusted audience from configuration. */
	readonly receivingAudience: string;
	readonly chain: readonly DelegationGrantRecord[];
	readonly profile: DelegatedProfile;
	readonly tuples: readonly DelegationTuple[];
	readonly now: number;
}): ChainValidation {
	const { chain, now } = input;
	// Operation tuples are captured once; coverage is decided on the frozen copy only.
	const tuples = captureUntrusted(input.tuples, { maxNodes: DELEGATION_TUPLE_CAPTURE_NODES }) as
		| readonly DelegationTuple[]
		| undefined;
	const fault = structuralFault(chain, input.tenantId);
	if (fault)
		return Object.freeze({ ok: false as const, code: "UNAVAILABLE" as const, reason: fault });
	const refused = (reason: string) =>
		Object.freeze({ ok: false as const, code: "REFUSED" as const, reason });
	const root = chain[0] as DelegationGrantRecord;
	if (!validOpaqueId(input.receivingAudience) || root.audience !== input.receivingAudience)
		return refused("audience");
	if (
		!validProfile(input.profile) ||
		!validInstant(now) ||
		!denseArray(tuples, DELEGATION_LIMITS.maxTuples) ||
		tuples.length === 0 ||
		!tuples.every(validTuple)
	)
		return refused("malformed_tuples");
	if (!withinManagedTargetLimit(input.profile, tuples)) return refused("managed_update_limit");
	const allowedOperations =
		input.delegableOperations instanceof Set
			? new Set<string>(input.delegableOperations)
			: Array.isArray(input.delegableOperations)
				? new Set<string>(input.delegableOperations)
				: undefined;
	if (!allowedOperations) return refused("operation_not_delegable");
	for (const tuple of tuples)
		if (
			!allowedOperations.has(operationKey({ profile: input.profile, permission: tuple.permission }))
		)
			return refused("operation_not_delegable");
	const mode = profileMode(input.profile);
	for (let index = 0; index < chain.length; index += 1) {
		const grant = chain[index] as DelegationGrantRecord;
		if (grant.revokedAt !== null) return refused("revoked");
		if (now < grant.bounds.notBefore || now >= grant.bounds.expiresAt) return refused("time");
		if (grant.depth > (root.maxOnwardHops as number)) return refused("hops");
		if (!grant.bounds.modes.includes(mode)) return refused("mode");
		if (
			index > 0 &&
			!boundsWithin(grant.bounds, (chain[index - 1] as DelegationGrantRecord).bounds)
		)
			return refused("widening");
		for (const tuple of tuples)
			if (!grantCoversTuple(grant, input.profile, tuple)) return refused("bounds");
	}
	return Object.freeze({
		ok: true as const,
		witness: Object.freeze({
			schema: "rolebook/delegation-witness/v1" as const,
			chain: Object.freeze(
				chain.map((grant) =>
					Object.freeze({
						id: grant.id,
						incarnation: grant.incarnation,
						revision: grant.revision,
						expiresAt: grant.bounds.expiresAt,
					}),
				),
			),
			chainExpiresAt: Math.min(...chain.map((grant) => grant.bounds.expiresAt)),
		}),
	});
}

function sha256(text: string): string {
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/**
 * The stable delegated-outcome lookup key. It binds only the tenant, the caller's idempotency key,
 * the dispatch mode, the authenticated actor, the represented subject and the protected profile,
 * so a retry finds its committed outcome after any grant, revision or policy change.
 */
export function delegatedLookupKey(
	raw: {
		readonly tenantId: string;
		readonly idempotencyKey: string;
		readonly actor: ResourceRef;
		readonly representedSubject: ResourceRef;
		readonly profile: DelegatedProfile;
	},
	admits: (value: unknown) => boolean = validOpaqueId,
): string {
	const input = captureUntrusted(raw) as typeof raw | undefined;
	if (
		input === undefined ||
		!validOpaqueId(input.tenantId) ||
		!admits(input.idempotencyKey) ||
		!validRef(input.actor) ||
		!validRef(input.representedSubject) ||
		!validProfile(input.profile)
	)
		throw new TypeError("Invalid delegated lookup identity");
	return sha256(
		canonicalValueJson({
			v: "rolebook/delegated-outcome-key/v1",
			tenant: input.tenantId,
			key: input.idempotencyKey,
			mode: "delegated",
			actor: [input.actor.type, input.actor.id],
			subject: [input.representedSubject.type, input.representedSubject.id],
			profile: input.profile,
		}),
	);
}

/**
 * The immutable intent digest: the canonical operation, resource selector, field and payload of
 * the original command. Volatile authority (grants, revisions, policy) never enters it.
 */
export function delegatedIntentDigest(input: {
	readonly profile: DelegatedProfile;
	readonly intent: unknown;
}): string {
	const profile = input.profile;
	const intent = captureUntrusted(input.intent);
	if (!validProfile(profile) || intent === undefined)
		throw new TypeError("Invalid delegated intent");
	return sha256(canonicalValueJson({ v: "rolebook/delegated-intent/v1", profile, intent }));
}

/**
 * The flat storage row both SQL adapters persist. Bounds are the canonical JSON of
 * `DelegationGrantBounds`; validity instants are duplicated as columns for SQL-side checks.
 */
export interface DelegationGrantRow {
	readonly tenantId: string;
	readonly id: string;
	readonly incarnation: string;
	readonly rootId: string;
	readonly parentId: string | null;
	readonly rootSubjectType: string;
	readonly rootSubjectId: string;
	readonly issuerType: string;
	readonly issuerId: string;
	readonly delegateType: string;
	readonly delegateId: string;
	readonly audience: string;
	readonly bounds: string;
	readonly notBefore: number;
	readonly expiresAt: number;
	readonly maxOnwardHops: number | null;
	readonly depth: number;
	readonly revision: number;
	readonly revokedAt: number | null;
	readonly createdAt: number;
}

export function encodeDelegationGrantRow(grant: DelegationGrantRecord): DelegationGrantRow {
	return Object.freeze({
		tenantId: grant.tenantId,
		id: grant.id,
		incarnation: grant.incarnation,
		rootId: grant.rootId,
		parentId: grant.parentId,
		rootSubjectType: grant.rootSubject.type,
		rootSubjectId: grant.rootSubject.id,
		issuerType: grant.issuer.type,
		issuerId: grant.issuer.id,
		delegateType: grant.delegate.type,
		delegateId: grant.delegate.id,
		audience: grant.audience,
		bounds: canonicalValueJson(grant.bounds),
		notBefore: grant.bounds.notBefore,
		expiresAt: grant.bounds.expiresAt,
		maxOnwardHops: grant.maxOnwardHops,
		depth: grant.depth,
		revision: grant.revision,
		revokedAt: grant.revokedAt,
		createdAt: grant.createdAt,
	});
}

const ROW_KEYS = [
	"tenantId",
	"id",
	"incarnation",
	"rootId",
	"parentId",
	"rootSubjectType",
	"rootSubjectId",
	"issuerType",
	"issuerId",
	"delegateType",
	"delegateId",
	"audience",
	"bounds",
	"notBefore",
	"expiresAt",
	"maxOnwardHops",
	"depth",
	"revision",
	"revokedAt",
	"createdAt",
] as const;

/** Policy-independent structural decode of stored bounds; requires the exact canonical form. */
function decodeBounds(text: string): DelegationGrantBounds | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (
		!exactKeys(value, ["operations", "modes", "anchors", "notBefore", "expiresAt"]) ||
		!denseArray(value.operations, DELEGATION_LIMITS.maxOperations) ||
		!denseArray(value.modes, DELEGATION_GRANT_MODES.length) ||
		!denseArray(value.anchors, DELEGATION_LIMITS.maxAnchors) ||
		value.operations.length === 0 ||
		value.modes.length === 0 ||
		value.anchors.length === 0 ||
		!value.modes.every((mode) => (DELEGATION_GRANT_MODES as readonly unknown[]).includes(mode)) ||
		!validInstant(value.notBefore) ||
		!validInstant(value.expiresAt) ||
		value.notBefore >= value.expiresAt
	)
		return undefined;
	const operations = value.operations.map(captureOperation);
	const anchors = value.anchors.map(captureAnchor);
	if (operations.some((op) => op === undefined) || anchors.some((a) => a === undefined))
		return undefined;
	const bounds: DelegationGrantBounds = {
		operations: operations as DelegationOperationBound[],
		modes: value.modes as DelegationGrantMode[],
		anchors: anchors as DelegationAnchor[],
		notBefore: value.notBefore,
		expiresAt: value.expiresAt,
	};
	const sorted = [
		sortedUnique(bounds.operations, operationKey),
		sortedUnique(bounds.modes, (mode) => mode),
		sortedUnique(bounds.anchors, anchorKey),
	];
	if (sorted.some((list) => list === undefined)) return undefined;
	const [sortedOperations, sortedModes, sortedAnchors] = sorted;
	const canonical = {
		...bounds,
		operations: sortedOperations,
		modes: sortedModes,
		anchors: sortedAnchors,
	};
	if (
		canonicalValueJson(canonical) !== text ||
		bounds.operations.some((op) => !bounds.modes.includes(profileMode(op.profile)))
	)
		return undefined;
	return Object.freeze({
		operations: Object.freeze(bounds.operations),
		modes: Object.freeze(bounds.modes),
		anchors: Object.freeze(bounds.anchors),
		notBefore: bounds.notBefore,
		expiresAt: bounds.expiresAt,
	});
}

/**
 * Decodes one stored row. `undefined` means the row is unreadable: callers treat an unreadable
 * selected leaf exactly like an unknown leaf (refused) and an unreadable dependent row as
 * unavailable. Chain-level relations are checked separately by `structuralFault`.
 */
export function decodeDelegationGrantRow(value: unknown): DelegationGrantRecord | undefined {
	if (!exactKeys(value, [...ROW_KEYS])) return undefined;
	const row = value as unknown as DelegationGrantRow;
	const ids = [row.tenantId, row.id, row.incarnation, row.rootId, row.audience];
	const refs = [
		[row.rootSubjectType, row.rootSubjectId],
		[row.issuerType, row.issuerId],
		[row.delegateType, row.delegateId],
	];
	if (
		!ids.every(validOpaqueId) ||
		!refs.every((pair) => pair.every(validOpaqueId)) ||
		(row.parentId !== null && !validOpaqueId(row.parentId)) ||
		typeof row.bounds !== "string" ||
		(row.maxOnwardHops !== null && row.maxOnwardHops !== 0 && row.maxOnwardHops !== 1) ||
		(row.depth !== 0 && row.depth !== 1) ||
		!Number.isSafeInteger(row.revision) ||
		row.revision < 1 ||
		(row.revokedAt !== null && !validInstant(row.revokedAt)) ||
		!validInstant(row.createdAt)
	)
		return undefined;
	const bounds = decodeBounds(row.bounds);
	if (!bounds || bounds.notBefore !== row.notBefore || bounds.expiresAt !== row.expiresAt)
		return undefined;
	return freezeRecord({
		tenantId: row.tenantId,
		id: row.id,
		incarnation: row.incarnation,
		rootId: row.rootId,
		parentId: row.parentId,
		rootSubject: { type: row.rootSubjectType, id: row.rootSubjectId },
		issuer: { type: row.issuerType, id: row.issuerId },
		delegate: { type: row.delegateType, id: row.delegateId },
		audience: row.audience,
		bounds,
		maxOnwardHops: row.maxOnwardHops as 0 | 1 | null,
		depth: row.depth as 0 | 1,
		revision: row.revision,
		revokedAt: row.revokedAt,
		createdAt: row.createdAt,
	});
}
