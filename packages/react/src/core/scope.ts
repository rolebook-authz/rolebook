import { canonicalJson } from "./canonical.js";

/** A resource the kit reads and changes: the same shape as `ResourceKey` in `@rolebook/sharing`. */
export interface SharingResource {
	readonly type: string;
	readonly id: string;
}

/** A subject or group reference: the same shape as `ResourceRef` in `@rolebook/sharing`. */
export interface SubjectRef {
	readonly type: string;
	readonly id: string;
}

/**
 * Who is looking, in which tenant, under which policy and context.
 *
 * The values are opaque labels the application already trusts: the authenticated actor's stable
 * id, the active tenant id, the deployed policy version or digest, and any other context that
 * changes what the server answers (an MFA level, an impersonation session). They are keys, never
 * credentials or authority: the server derives the real actor and tenant from the request.
 *
 * Two identities are derived from a scope, on purpose with different breadth (see DESIGN.md):
 * - **Cache identity** (`scopeKey`): actor, tenant, policy, context and resource. Any change in
 *   any of them reads again, so an answer made under one policy or context is never shown under
 *   another.
 * - **Intent identity**: tenant, actor, and the projected command only, which is what the server's
 *   idempotency fingerprint binds. A policy rollout or a context change therefore never makes an
 *   unresolved command look new: it stays blocked until it is resolved.
 */
export interface SharingScope {
	readonly actor: string;
	readonly tenant: string;
	readonly policy: string;
	readonly context?: string;
}

const SCOPE_VERSION = "rolebook-react/scope/v1";
const MAX_LABEL_LENGTH = 512;

function label(name: string, value: unknown): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_LABEL_LENGTH) {
		throw new TypeError(
			`SharingScope.${name} must be a non-empty string of at most 512 characters`,
		);
	}
	return value;
}

/** Validates a scope and returns a frozen copy. A missing or empty part throws: no default scope. */
export function normalizeScope(scope: SharingScope): SharingScope {
	if (typeof scope !== "object" || scope === null) {
		throw new TypeError("SharingScope must be an object");
	}
	const normalized: { actor: string; tenant: string; policy: string; context?: string } = {
		actor: label("actor", scope.actor),
		tenant: label("tenant", scope.tenant),
		policy: label("policy", scope.policy),
	};
	if (scope.context !== undefined) normalized.context = label("context", scope.context);
	return Object.freeze(normalized);
}

/** Validates a resource reference and returns a frozen copy of exactly `type` and `id`. */
export function normalizeResource(resource: SharingResource): SharingResource {
	if (typeof resource !== "object" || resource === null) {
		throw new TypeError("resource must be an object");
	}
	const { type, id } = resource;
	if (typeof type !== "string" || type.length === 0 || type.length > 128) {
		throw new TypeError("resource.type must be a string of 1 to 128 characters");
	}
	if (typeof id !== "string" || id.length === 0 || id.length > 128) {
		throw new TypeError("resource.id must be a string of 1 to 128 characters");
	}
	return Object.freeze({ type, id });
}

/** The canonical key of a scope alone: actor, tenant, policy and context. */
export function baseScopeKey(scope: SharingScope): string {
	const s = normalizeScope(scope);
	return canonicalJson([SCOPE_VERSION, s.tenant, s.actor, s.policy, s.context ?? null]);
}

/** The cache key of one resource inside one scope. Distinct scopes never share a key. */
export function scopeKey(scope: SharingScope, resource: SharingResource): string {
	const s = normalizeScope(scope);
	const r = normalizeResource(resource);
	return canonicalJson([
		SCOPE_VERSION,
		s.tenant,
		s.actor,
		s.policy,
		s.context ?? null,
		r.type,
		r.id,
	]);
}

/** Whether a key produced by `scopeKey` belongs to the scope with this `baseScopeKey`. */
export function keyBelongsTo(key: string, base: string): boolean {
	// Both are canonical JSON arrays; the resource key extends the base array by two elements.
	return key.startsWith(`${base.slice(0, -1)},`);
}

/** The credential part of a scope: what the server's idempotency binding names. */
export function credentialKey(scope: SharingScope): string {
	const s = normalizeScope(scope);
	return canonicalJson(["rolebook-react/credential/v1", s.tenant, s.actor]);
}
