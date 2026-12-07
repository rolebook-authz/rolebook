import { canonicalValueJson } from "@rolebook/core";

/** Format ceilings, not deployment guarantees or permission to weaken server limits. */
export const checkpointLimits = Object.freeze({
	encodedBytes: 8192,
	floors: 64,
	scopeBytes: 512,
	identifierBytes: 128,
	opaqueIdBytes: 256,
	opaqueIdCodeUnits: 128,
	maxDepth: 8,
	maxNodes: 1024,
	maxLifetimeMs: 300_000,
	maxClockSkewMs: 30_000,
	maxUnixMs: 253_402_300_799_999,
	maxWaitMs: 5000,
	maxStaleMs: 60_000,
});

export interface CheckpointAuthority {
	readonly application: string;
	readonly environment: string;
	readonly tenant: string;
	readonly authoritySet: string;
	readonly restoreEpoch: string;
}
export interface CheckpointPrincipal {
	readonly type: string;
	readonly id: string;
}
export type CheckpointOperationScope =
	| {
			readonly kind: "resource";
			readonly resourceType: string;
			readonly resourceId: string;
			readonly incarnation: string;
	  }
	| { readonly kind: "tenantList"; readonly resourceType: string; readonly listingDomain: string };
export type CheckpointFloor =
	| {
			readonly domain: "policy";
			readonly scope: { readonly kind: "authorityPolicy" };
			readonly revision: string;
	  }
	| {
			readonly domain: "tenantRoles";
			readonly scope: { readonly kind: "tenantRoles" };
			readonly revision: string;
	  }
	| {
			readonly domain: "sharing";
			readonly scope: {
				readonly kind: "resourceSharing";
				readonly resourceType: string;
				readonly resourceId: string;
				readonly incarnation: string;
			};
			readonly revision: string;
	  }
	| {
			readonly domain: "identityProjection";
			readonly scope: {
				readonly kind: "principalProjection";
				readonly projection: string;
				readonly principalType: string;
				readonly principalId: string;
			};
			readonly revision: string;
	  }
	| {
			readonly domain: "groupMembership";
			readonly scope: {
				readonly kind: "groupMember";
				readonly projection: string;
				readonly groupType: string;
				readonly groupId: string;
				readonly memberType: string;
				readonly memberId: string;
			};
			readonly revision: string;
	  };
export interface CheckpointContext {
	readonly issuer: string;
	readonly audience: string;
	readonly authority: CheckpointAuthority;
	readonly principal: CheckpointPrincipal;
	readonly operationScope: CheckpointOperationScope;
	readonly profile: "local-authority-v1";
}
export interface CheckpointPayload extends CheckpointContext {
	readonly schema: 1;
	readonly checkpointId: string;
	readonly issuedAtMs: number;
	readonly expiresAtMs: number;
	readonly floors: readonly CheckpointFloor[];
}
export type CheckpointProducerRegistration = CheckpointFloor extends infer F
	? F extends { readonly domain: infer D; readonly scope: infer S }
		? D extends "groupMembership"
			? never
			: { readonly producerId: string; readonly domain: D; readonly scope: S }
		: never
	: never;
declare const registryBrand: unique symbol;
/** Only the factory can produce a registry accepted by this module. */
export interface CheckpointObservationRegistry {
	readonly [registryBrand]: true;
}
export interface CheckpointObservation {
	readonly producerId: string;
	readonly floor: CheckpointFloor;
}
/** Trusted application evidence, not a database or restore-safety attestation. */
export interface CheckpointSnapshot {
	readonly context: CheckpointContext;
	readonly mode: "consistentLocalSnapshot";
	readonly snapshotId: string;
	readonly observedAtMs: number;
	readonly validUntilMs: number;
	readonly observations: readonly CheckpointObservation[];
}
export type CheckpointFloorComparison =
	| { readonly status: "met" }
	| { readonly status: "unmet" }
	| {
			readonly status: "unavailable";
			readonly reason:
				| "unsupported_mode"
				| "incompatible_checkpoint"
				| "dependency_unavailable"
				| "projection_expired";
	  };
export class CheckpointContractError extends TypeError {
	readonly code = "INVALID_CHECKPOINT" as const;
	constructor() {
		super("Invalid Rolebook checkpoint contract");
		this.name = "CheckpointContractError";
	}
}

const utf8 = new TextEncoder();
const maximumRevision = 9_223_372_036_854_775_807n;
const safeName = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const forbiddenNames = new Set(["__proto__", "prototype", "constructor"]);
const contextKeys = ["issuer", "audience", "authority", "principal", "operationScope", "profile"];
type Row = Record<string, unknown>;
function invalid(): never {
	throw new CheckpointContractError();
}

/** Reject accessors before reading any values; capture bounded own JSON data only. */
function capture(value: unknown): unknown {
	let nodes = 0,
		stringBytes = 0;
	const ancestors = new Set<object>();
	function visit(input: unknown, depth: number): unknown {
		if (typeof input === "string") {
			if (input.length > checkpointLimits.encodedBytes || !input.isWellFormed()) invalid();
			stringBytes += utf8.encode(input).length;
			if (stringBytes > checkpointLimits.encodedBytes) invalid();
			return input;
		}
		if (input === null || typeof input === "boolean") return input;
		if (typeof input === "number")
			return Number.isFinite(input) && !Object.is(input, -0) ? input : invalid();
		if (
			typeof input !== "object" ||
			depth > checkpointLimits.maxDepth ||
			++nodes > checkpointLimits.maxNodes ||
			ancestors.has(input)
		)
			invalid();
		const array = Array.isArray(input),
			prototype = Object.getPrototypeOf(input);
		if (!array && prototype !== Object.prototype && prototype !== null) invalid();
		if (array && prototype !== Array.prototype) invalid();
		const keys = Reflect.ownKeys(input);
		if (
			keys.length > (array ? checkpointLimits.floors + 1 : 16) ||
			keys.some((key) => typeof key !== "string")
		)
			invalid();
		const descriptors = Object.getOwnPropertyDescriptors(input);
		ancestors.add(input);
		try {
			if (array) {
				const length = descriptors.length?.value;
				if (
					!Number.isInteger(length) ||
					length < 0 ||
					length > checkpointLimits.floors ||
					keys.length !== length + 1
				)
					invalid();
				const result: unknown[] = [];
				for (let index = 0; index < length; index++) {
					const descriptor = descriptors[String(index)];
					if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid();
					result.push(visit(descriptor.value, depth + 1));
				}
				return Object.freeze(result);
			}
			if (keys.length > 16) invalid();
			const result: Row = Object.create(null);
			for (const key of keys as string[]) {
				const descriptor = descriptors[key];
				if (
					key.length > 128 ||
					!safeName.test(key) ||
					forbiddenNames.has(key) ||
					!descriptor ||
					!("value" in descriptor) ||
					!descriptor.enumerable
				)
					invalid();
				result[key] = visit(descriptor.value, depth + 1);
			}
			return Object.freeze(result);
		} finally {
			ancestors.delete(input);
		}
	}
	try {
		return visit(value, 1);
	} catch {
		return invalid();
	}
}
function row(value: unknown, keys: readonly string[]): Row {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
	const r = value as Row;
	if (Object.keys(r).length !== keys.length || keys.some((key) => !Object.hasOwn(r, key)))
		invalid();
	return r;
}
function text(
	value: unknown,
	maximum: number = checkpointLimits.identifierBytes,
): asserts value is string {
	if (
		typeof value !== "string" ||
		!value.length ||
		!value.isWellFormed() ||
		utf8.encode(value).length > maximum
	)
		invalid();
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		if (unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f)) invalid();
	}
}
function name(value: unknown): void {
	text(value);
	if (!safeName.test(value) || forbiddenNames.has(value)) invalid();
}
function id(value: unknown): void {
	text(value, checkpointLimits.opaqueIdBytes);
	if (value.length > checkpointLimits.opaqueIdCodeUnits) invalid();
}
function timestamp(value: unknown): asserts value is number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		Object.is(value, -0) ||
		value < 0 ||
		value > checkpointLimits.maxUnixMs
	)
		invalid();
}
function revision(value: unknown): asserts value is string {
	if (
		typeof value !== "string" ||
		value.length > 19 ||
		!/^(0|[1-9][0-9]*)$/.test(value) ||
		BigInt(value) > maximumRevision
	)
		invalid();
}
export function validateCheckpointAuthority(value: unknown): void {
	const a = row(value, ["application", "environment", "tenant", "authoritySet", "restoreEpoch"]);
	for (const key of ["application", "environment", "authoritySet", "restoreEpoch"]) text(a[key]);
	id(a.tenant);
}
function validateContext(value: unknown): CheckpointContext {
	const r = row(value, contextKeys);
	text(r.issuer);
	text(r.audience);
	if (r.profile !== "local-authority-v1") invalid();
	validateCheckpointAuthority(r.authority);
	const p = row(r.principal, ["type", "id"]);
	name(p.type);
	id(p.id);
	const scope = r.operationScope as Row | undefined;
	if (scope?.kind === "resource") {
		row(scope, ["kind", "resourceType", "resourceId", "incarnation"]);
		name(scope.resourceType);
		id(scope.resourceId);
		id(scope.incarnation);
	} else if (scope?.kind === "tenantList") {
		row(scope, ["kind", "resourceType", "listingDomain"]);
		name(scope.resourceType);
		text(scope.listingDomain);
	} else invalid();
	if (utf8.encode(canonicalValueJson(scope)).length > checkpointLimits.scopeBytes) invalid();
	return r as unknown as CheckpointContext;
}
function contextOf(payload: CheckpointPayload | Row): Row {
	const context: Row = Object.create(null);
	for (const key of contextKeys) context[key] = (payload as unknown as Row)[key];
	return context;
}
function validateFloor(value: unknown): CheckpointFloor {
	const r = row(value, ["domain", "scope", "revision"]);
	revision(r.revision);
	let scope: Row;
	switch (r.domain) {
		case "policy":
			scope = row(r.scope, ["kind"]);
			if (scope.kind !== "authorityPolicy") invalid();
			break;
		case "tenantRoles":
			scope = row(r.scope, ["kind"]);
			if (scope.kind !== "tenantRoles") invalid();
			break;
		case "sharing":
			scope = row(r.scope, ["kind", "resourceType", "resourceId", "incarnation"]);
			if (scope.kind !== "resourceSharing") invalid();
			name(scope.resourceType);
			id(scope.resourceId);
			id(scope.incarnation);
			break;
		case "identityProjection":
			scope = row(r.scope, ["kind", "projection", "principalType", "principalId"]);
			if (scope.kind !== "principalProjection") invalid();
			text(scope.projection);
			name(scope.principalType);
			id(scope.principalId);
			break;
		case "groupMembership":
			scope = row(r.scope, [
				"kind",
				"projection",
				"groupType",
				"groupId",
				"memberType",
				"memberId",
			]);
			if (scope.kind !== "groupMember") invalid();
			text(scope.projection);
			name(scope.groupType);
			id(scope.groupId);
			name(scope.memberType);
			id(scope.memberId);
			break;
		default:
			return invalid();
	}
	if (utf8.encode(canonicalValueJson(scope)).length > checkpointLimits.scopeBytes) invalid();
	return r as unknown as CheckpointFloor;
}
function keyOf(floor: Pick<CheckpointFloor, "domain" | "scope">): string {
	return canonicalValueJson([floor.domain, floor.scope]);
}
function compareFloor(a: CheckpointFloor, b: CheckpointFloor): number {
	if (a.domain !== b.domain) return a.domain < b.domain ? -1 : 1;
	const x = utf8.encode(canonicalValueJson(a.scope)),
		y = utf8.encode(canonicalValueJson(b.scope));
	for (let i = 0; i < Math.min(x.length, y.length); i++)
		if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
	return x.length - y.length;
}
function floors(value: unknown, sorted: boolean): readonly CheckpointFloor[] {
	if (!Array.isArray(value) || !value.length || value.length > checkpointLimits.floors) invalid();
	const seen = new Set<string>();
	const result = value.map((entry) => {
		const f = validateFloor(entry),
			key = keyOf(f);
		if (seen.has(key)) invalid();
		seen.add(key);
		return f;
	});
	if (sorted) {
		for (let i = 1; i < result.length; i++)
			if (compareFloor(result[i - 1] as CheckpointFloor, result[i] as CheckpointFloor) >= 0)
				invalid();
	} else result.sort(compareFloor);
	return Object.freeze(result);
}
function binding(floor: CheckpointFloor, context: CheckpointContext): void {
	if (floor.domain === "sharing") {
		const operation = context.operationScope;
		if (
			operation.kind !== "resource" ||
			floor.scope.resourceType !== operation.resourceType ||
			floor.scope.resourceId !== operation.resourceId ||
			floor.scope.incarnation !== operation.incarnation
		)
			invalid();
	}
	if (
		floor.domain === "identityProjection" &&
		(floor.scope.principalType !== context.principal.type ||
			floor.scope.principalId !== context.principal.id)
	)
		invalid();
	if (
		floor.domain === "groupMembership" &&
		(floor.scope.memberType !== context.principal.type ||
			floor.scope.memberId !== context.principal.id)
	)
		invalid();
}

/** Structural capture only; the codec separately authenticates bytes and checks trusted time. */
export function captureCheckpointPayload(value: unknown): CheckpointPayload {
	const r = row(capture(value), [
		...contextKeys,
		"schema",
		"checkpointId",
		"issuedAtMs",
		"expiresAtMs",
		"floors",
	]);
	const context = validateContext(contextOf(r));
	if (
		r.schema !== 1 ||
		typeof r.checkpointId !== "string" ||
		!/^[A-Za-z0-9_-]{21}[AQgw]$/.test(r.checkpointId)
	)
		invalid();
	timestamp(r.issuedAtMs);
	timestamp(r.expiresAtMs);
	if (
		r.expiresAtMs <= r.issuedAtMs ||
		r.expiresAtMs - r.issuedAtMs > checkpointLimits.maxLifetimeMs
	)
		invalid();
	for (const floor of floors(r.floors, true)) binding(floor, context);
	if (utf8.encode(canonicalValueJson(r)).length > checkpointLimits.encodedBytes) invalid();
	return r as unknown as CheckpointPayload;
}
export function captureCheckpointContext(value: unknown): CheckpointContext {
	return validateContext(capture(value));
}
export function checkpointFloorKey(floor: CheckpointFloor): string {
	return keyOf(validateFloor(capture(floor)));
}
/** Issuer-side preparation only: received payloads must already use this order. */
export function canonicalCheckpointFloors(
	value: readonly CheckpointFloor[],
): readonly CheckpointFloor[] {
	return floors(capture(value), false);
}
export function checkpointCompatibility(
	payload: CheckpointPayload,
	context: CheckpointContext,
): "compatible" | "incompatible_checkpoint" | "unsupported_mode" {
	const p = captureCheckpointPayload(payload),
		c = captureCheckpointContext(context);
	if (canonicalValueJson(contextOf(p)) !== canonicalValueJson(c)) return "incompatible_checkpoint";
	if (
		p.operationScope.kind === "tenantList" ||
		p.floors.some((f) => f.domain === "groupMembership")
	)
		return "unsupported_mode";
	return "compatible";
}

type RegistryData = {
	readonly context: CheckpointContext;
	readonly producers: ReadonlyMap<string, string>;
};
const registries = new WeakMap<CheckpointObservationRegistry, RegistryData>();
/** Trusted configuration: registration asserts producer semantics; it does not prove them. */
export function createCheckpointObservationRegistry(
	context: CheckpointContext,
	registrations: readonly CheckpointProducerRegistration[],
): CheckpointObservationRegistry {
	const c = captureCheckpointContext(context),
		entries = capture(registrations);
	if (c.operationScope.kind !== "resource" || !Array.isArray(entries) || !entries.length) invalid();
	const producers = new Map<string, string>();
	for (const entry of entries) {
		const r = row(entry, ["producerId", "domain", "scope"]);
		text(r.producerId);
		const f = validateFloor({ domain: r.domain, scope: r.scope, revision: "0" });
		binding(f, c);
		const key = keyOf(f);
		if (f.domain === "groupMembership" || producers.has(key)) invalid();
		producers.set(key, r.producerId);
	}
	const registry = Object.freeze(Object.create(null)) as CheckpointObservationRegistry;
	registries.set(registry, { context: c, producers });
	return registry;
}
function captureSnapshot(value: unknown): CheckpointSnapshot {
	const r = row(capture(value), [
		"context",
		"mode",
		"snapshotId",
		"observedAtMs",
		"validUntilMs",
		"observations",
	]);
	const c = validateContext(r.context);
	if (r.mode !== "consistentLocalSnapshot") invalid();
	text(r.snapshotId);
	timestamp(r.observedAtMs);
	timestamp(r.validUntilMs);
	if (
		r.validUntilMs <= r.observedAtMs ||
		!Array.isArray(r.observations) ||
		r.observations.length > checkpointLimits.floors
	)
		invalid();
	const seen = new Set<string>();
	for (const entry of r.observations) {
		const o = row(entry, ["producerId", "floor"]);
		text(o.producerId);
		const f = validateFloor(o.floor);
		binding(f, c);
		const key = keyOf(f);
		if (seen.has(key)) invalid();
		seen.add(key);
	}
	return r as unknown as CheckpointSnapshot;
}
const unavailable = (
	reason: Extract<CheckpointFloorComparison, { status: "unavailable" }>["reason"],
): CheckpointFloorComparison => Object.freeze({ status: "unavailable", reason });
/** No authentication, authorization, SQL snapshot proof, or restore-epoch verification occurs here. */
export function compareCheckpointFloors(
	payload: CheckpointPayload,
	context: CheckpointContext,
	registry: CheckpointObservationRegistry,
	snapshot: CheckpointSnapshot,
	nowMs: number,
): CheckpointFloorComparison {
	const p = captureCheckpointPayload(payload),
		c = captureCheckpointContext(context),
		s = captureSnapshot(snapshot);
	timestamp(nowMs);
	const registered = registries.get(registry);
	if (!registered) invalid();
	const compatibility = checkpointCompatibility(p, c);
	if (compatibility !== "compatible") return unavailable(compatibility);
	if (
		canonicalValueJson(c) !== canonicalValueJson(registered.context) ||
		canonicalValueJson(c) !== canonicalValueJson(s.context)
	)
		return unavailable("incompatible_checkpoint");
	let unsupported = false,
		missing = false,
		unmet = false;
	const observed = new Map<string, CheckpointObservation>();
	for (const observation of s.observations) {
		const key = keyOf(observation.floor);
		if (observation.floor.domain === "groupMembership" || !registered.producers.has(key))
			unsupported = true;
		else if (registered.producers.get(key) !== observation.producerId) missing = true;
		observed.set(key, observation);
	}
	for (const floor of p.floors) {
		const key = keyOf(floor),
			observation = observed.get(key);
		if (!registered.producers.has(key)) unsupported = true;
		else if (!observation || registered.producers.get(key) !== observation.producerId)
			missing = true;
		else if (BigInt(observation.floor.revision) < BigInt(floor.revision)) unmet = true;
	}
	if (unsupported) return unavailable("unsupported_mode");
	if (missing || s.observedAtMs > nowMs) return unavailable("dependency_unavailable");
	if (s.validUntilMs <= nowMs) return unavailable("projection_expired");
	return Object.freeze({ status: unmet ? "unmet" : "met" });
}
