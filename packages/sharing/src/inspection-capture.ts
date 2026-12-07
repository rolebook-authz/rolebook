/**
 * Descriptor-safe capture for current-state inspection: the caller's request, the principals the
 * identity adapter resolves, and the resource state the storage adapter reads. Each is read once
 * into a frozen copy, so nothing a caller or provider changes afterwards reaches the evaluation.
 */
import {
	prepareAssignments,
	type ResourceRef,
	type Subject,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";
import { actionPermission, captureResolvedPrincipal, resourceConfiguration } from "./access.js";
import { validOpaqueId } from "./commands.js";
import { captureRef, sameRef } from "./refs.js";
import type {
	ResourceKey,
	SharingAccessSnapshot,
	SharingMembership,
	SharingOwnership,
	SharingResourceConfigurations,
	TenantContext,
	TenantPrincipal,
} from "./types.js";

/** Largest serialized request, in UTF-8 bytes. */
export const MAX_INSPECTION_INPUT_BYTES = 8 * 1024;
/** Most values (objects and strings) one request may hold. */
export const MAX_INSPECTION_INPUT_NODES = 32;
/** Deepest nesting one request may hold; the request object itself is depth 1. */
export const MAX_INSPECTION_INPUT_DEPTH = 4;
/** Core's string limit, which also bounds a concrete field path. */
const MAX_FIELD_LENGTH = 512;
/** Core's field-path segment limit. */
const MAX_FIELD_SEGMENTS = 16;
/** Core's policy-name grammar, which every field-path segment must match. */
const FIELD_SEGMENT = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const REQUEST_KEYS = new Set(["resource", "action", "subject", "field"]);

/** A validated inspection request. `target` is the requested subject, or the bound actor. */
export interface InspectionRequest {
	readonly resource: ResourceKey;
	readonly action: string;
	readonly target: ResourceRef;
	readonly field?: string;
}

type Captured = string | { readonly [key: string]: Captured };

/** Thrown inside capture only; every throw, this one or a Proxy trap's, means INVALID_REQUEST. */
const INVALID_INPUT = Object.freeze(new Error("invalid inspection input"));

function invalid(): never {
	throw INVALID_INPUT;
}

/**
 * Copy one request value: a string, or a plain object of own enumerable data properties keyed by
 * strings. Arrays, other primitives, symbols, accessors, and non-enumerable keys are refused. The
 * key count is bounded before any key is read, so a hostile object cannot make capture unbounded.
 */
function captureValue(value: unknown, depth: number, budget: { nodes: number }): Captured {
	if (depth > MAX_INSPECTION_INPUT_DEPTH) invalid();
	budget.nodes += 1;
	if (budget.nodes > MAX_INSPECTION_INPUT_NODES) invalid();
	if (typeof value === "string") {
		if (value.length > MAX_INSPECTION_INPUT_BYTES) invalid();
		return value;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) invalid();
	const keys = Reflect.ownKeys(value);
	if (keys.length > MAX_INSPECTION_INPUT_NODES) invalid();
	const copy: Record<string, Captured> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string") invalid();
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) invalid();
		copy[key] = captureValue(descriptor.value, depth + 1, budget);
	}
	return Object.freeze(copy);
}

/** A captured `{ type, id }` reference with no other key, or `undefined`. */
function referenceOf(value: Captured | undefined): ResourceRef | undefined {
	if (value === undefined || typeof value === "string") return undefined;
	const keys = Object.keys(value);
	if (keys.length !== 2) return undefined;
	const type = value.type;
	const id = value.id;
	if (!validOpaqueId(type) || !validOpaqueId(id)) return undefined;
	return Object.freeze({ type, id });
}

/** Core's concrete-field grammar: dot-separated policy names, no wildcards. */
export function concreteField(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_FIELD_LENGTH)
		return false;
	const segments = value.split(".");
	return (
		segments.length <= MAX_FIELD_SEGMENTS &&
		segments.every((segment) => FIELD_SEGMENT.test(segment) && !UNSAFE_SEGMENTS.has(segment))
	);
}

/**
 * Capture and validate one `explain` input against the static resource catalog. `undefined` means
 * `INVALID_REQUEST`: anything but the exact bounded shape, an unknown resource type or action, a
 * malformed field, or a throwing Proxy trap. An optional key, when present, must hold its value:
 * an explicit `undefined` is refused like any other wrong type.
 */
export function captureInspectionInput(
	input: unknown,
	catalog: SharingResourceConfigurations,
	actor: ResourceRef,
): InspectionRequest | undefined {
	let captured: Captured;
	try {
		captured = captureValue(input, 1, { nodes: 0 });
	} catch {
		return undefined;
	}
	if (typeof captured === "string") return undefined;
	if (Buffer.byteLength(JSON.stringify(captured), "utf8") > MAX_INSPECTION_INPUT_BYTES)
		return undefined;
	if (Object.keys(captured).some((key) => !REQUEST_KEYS.has(key))) return undefined;
	const resource = referenceOf(captured.resource);
	const action = captured.action;
	if (!resource || typeof action !== "string") return undefined;
	const configuration = resourceConfiguration(catalog, resource.type);
	if (!configuration || actionPermission(configuration, action) === undefined) return undefined;
	const hasSubject = Object.hasOwn(captured, "subject");
	const target = hasSubject ? referenceOf(captured.subject) : actor;
	if (!target) return undefined;
	const hasField = Object.hasOwn(captured, "field");
	const field = captured.field;
	if (hasField && !concreteField(field)) return undefined;
	return Object.freeze({
		resource,
		action,
		target,
		...(hasField ? { field: field as string } : {}),
	});
}

/** How a resolved principal can be used by inspection. */
export type PrincipalCapture =
	| { readonly status: "eligible"; readonly principal: TenantPrincipal }
	| { readonly status: "ineligible" }
	| { readonly status: "malformed" };

const INELIGIBLE: PrincipalCapture = Object.freeze({ status: "ineligible" });
const MALFORMED: PrincipalCapture = Object.freeze({ status: "malformed" });

/**
 * Copy a subject with its condition attributes deep-frozen through Core's own bounded snapshot,
 * the one `trustedResource` applies to resource attributes, so the binding cannot observe a later
 * change to the provider's object.
 */
function captureSubject(value: unknown): Subject | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { type, id, attributes } = value as Subject;
	if (!validOpaqueId(type) || !validOpaqueId(id)) return undefined;
	if (attributes === undefined) return Object.freeze({ type, id });
	const frozen = trustedResource(Object.freeze({ type: "subject", id: "subject" }), [], attributes);
	return Object.freeze({ type, id, attributes: frozen.attributes });
}

/**
 * Classify and freeze what the identity adapter resolved for `requested`. Absent or
 * `eligible: false` is `ineligible`. Anything else that is not an eligible, individual principal
 * of this tenant with the requested subject and Core-valid assignments is `malformed`. Every field
 * is read once; the existing identity contract (`captureResolvedPrincipal`) then validates the
 * frozen copy. Only what a Rolebook binding uses is kept.
 */
export function captureInspectionPrincipal(
	context: TenantContext,
	requested: ResourceRef,
	resolved: unknown,
): PrincipalCapture {
	if (resolved === undefined || resolved === null) return INELIGIBLE;
	if (typeof resolved !== "object") return MALFORMED;
	try {
		const { eligible, subject, tenantScope, assignments, group, groups } =
			resolved as TenantPrincipal;
		if (eligible === false) return INELIGIBLE;
		if (eligible !== true) return MALFORMED;
		const capturedSubject = captureSubject(subject);
		const scope = captureRef(tenantScope);
		const prepared = prepareAssignments(assignments as unknown);
		if (!capturedSubject || !scope || !prepared) return MALFORMED;
		const candidate: TenantPrincipal = Object.freeze({
			eligible: true,
			subject: capturedSubject,
			tenantScope: scope,
			assignments: prepared,
			...(group === undefined ? {} : { group }),
			...(groups === undefined ? {} : { groups }),
		});
		const principal = captureResolvedPrincipal(context, requested, candidate, "actor");
		return principal ? Object.freeze({ status: "eligible", principal }) : MALFORMED;
	} catch {
		return MALFORMED;
	}
}

/** A stored instant as a finite millisecond count, read without invoking a caller's `getTime`. */
function instant(value: unknown): number | undefined {
	const time = Date.prototype.getTime.call(value);
	return Number.isFinite(time) ? time : undefined;
}

function captureOwnership(value: unknown): SharingOwnership | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { subject, createdAt, createdBy } = value as SharingOwnership;
	const owner = captureRef(subject);
	const created = instant(createdAt);
	const creator = captureRef(createdBy);
	if (!owner || created === undefined || !creator) return undefined;
	return Object.freeze({ subject: owner, createdAt: new Date(created), createdBy: creator });
}

function captureMembership(value: unknown): SharingMembership | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { subject, role, createdAt, createdBy, expiresAt } = value as SharingMembership;
	const member = captureRef(subject);
	const created = instant(createdAt);
	const creator = captureRef(createdBy);
	const expires = expiresAt === undefined ? undefined : instant(expiresAt);
	if (
		!member ||
		typeof role !== "string" ||
		created === undefined ||
		!creator ||
		(expiresAt !== undefined && expires === undefined)
	)
		return undefined;
	return Object.freeze({
		subject: member,
		role,
		createdAt: new Date(created),
		createdBy: creator,
		...(expires === undefined ? {} : { expiresAt: new Date(expires) }),
	});
}

function captureMemberships(value: unknown): readonly SharingMembership[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return undefined;
	const memberships: SharingMembership[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor)) return undefined;
		const membership = captureMembership(descriptor.value);
		if (!membership) return undefined;
		memberships.push(membership);
	}
	return Object.freeze(memberships);
}

function captureResource(value: unknown): TrustedResource | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { ref, ancestors, attributes } = value as TrustedResource;
	if (ancestors === undefined || attributes === undefined) return undefined;
	return trustedResource(ref, ancestors, attributes);
}

/**
 * Freeze the complete resource state `readState` returned, every field read once. One membership
 * that does not decode makes the whole capture unusable: a partial list could drop the membership
 * carrying a deny, so the caller answers `INSPECTION_UNAVAILABLE` rather than a truncated answer.
 */
export function captureAccessSnapshot(
	value: SharingAccessSnapshot,
	context: TenantContext,
	resource: ResourceKey,
): SharingAccessSnapshot | undefined {
	try {
		const {
			tenantId,
			resourceId,
			resource: trusted,
			resourceVersion,
			sharingRevision,
			ownership,
			memberships,
			incarnationId,
		} = value;
		if (
			tenantId !== context.tenantId ||
			resourceId !== resource.id ||
			typeof resourceVersion !== "string" ||
			typeof sharingRevision !== "string" ||
			(incarnationId !== undefined && typeof incarnationId !== "string")
		)
			return undefined;
		const frozenResource = captureResource(trusted);
		const owner = captureOwnership(ownership);
		const members = captureMemberships(memberships);
		if (!frozenResource || !sameRef(frozenResource.ref, resource) || !owner || !members)
			return undefined;
		return Object.freeze({
			tenantId,
			resourceId,
			resource: frozenResource,
			resourceVersion,
			sharingRevision,
			ownership: owner,
			memberships: members,
			...(incarnationId === undefined ? {} : { incarnationId }),
		});
	} catch {
		return undefined;
	}
}
