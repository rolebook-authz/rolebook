import type { ResourceRef } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import { type GroupPrincipalRef, MAX_CANDIDATE_HINT_SIZE, MAX_GROUP_PRINCIPALS } from "./types.js";

/**
 * Reference identity and de-duplication, shared so the core sharing layer and every first-party
 * storage adapter agree. Both are used to build `requiredEligibleSubjects`, where a subject dropped
 * by one implementation and kept by another is a difference in what gets fenced.
 */
export function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

/**
 * The operator message an adapter logs, once, when a mutation carries authorization facts but no
 * fact fence is configured. The mutation still fails closed; this only says what is missing. The
 * text is adapter-neutral: each adapter passes its own `hint` naming the fix that exists for its
 * storage, so no adapter points operators at a fence another storage ships.
 */
export function missingFactFenceMessage(
	adapter: string,
	facts: readonly { readonly type: string }[],
	hint?: string,
): string {
	const types = [...new Set(facts.map((fact) => fact.type))].join(", ");
	const base = `${adapter}: a mutation carried authorization facts (${types}) but revalidateAuthorizationFacts is not configured, so it was rejected as identity_ineligible. Configure a fact fence for these types.`;
	return hint ? `${base} ${hint}` : base;
}

/**
 * The operator message a first-party SQL adapter logs, once per adapter instance, when a fresh
 * email invitation is issued without a verified-email recipient fence. The issuing and
 * accepting adapters may be configured separately. It names no tenant, resource, address,
 * token or command data.
 */
export function missingEmailInvitationFenceMessage(adapter: string): string {
	return `${adapter}: an email invitation was issued but lockInvitationRecipient is not configured on this adapter. Configure the adapter that accepts invitations with a verified-email recipient fence. Use requireCapabilities: ["emailInvitations"] there to check the configuration at startup.`;
}

/** Preserve first-seen order and drop later duplicates. */
export function dedupeRefs(refs: readonly ResourceRef[]): readonly ResourceRef[] {
	return Object.freeze(
		refs.filter(
			(candidate, index, all) => all.findIndex((other) => sameRef(candidate, other)) === index,
		),
	);
}

/**
 * Brand a reference as a flat group principal, such as a team. The copy is frozen, and its brand
 * is compile-time only: it keeps the reference out of ownership paths typed with `OwnerRef`.
 */
export function groupPrincipal(ref: ResourceRef): GroupPrincipalRef {
	const { type, id } = ref;
	if (!validOpaqueId(type) || !validOpaqueId(id))
		throw new TypeError("group principals require a bounded type and id");
	return Object.freeze({ type, id }) as GroupPrincipalRef;
}

/**
 * Snapshot a read's optional `requestingPrincipals` projection before any storage work, so every
 * first-party adapter filters memberships by the same principals. `undefined` means no projection
 * was requested. `null` means the value is not a dense array of at most `1 + MAX_GROUP_PRINCIPALS`
 * well-formed opaque references, or reading it threw; adapters answer that with an empty read
 * rather than an unprojected one. Duplicates are dropped and the first-seen order is kept.
 */
export function captureRequestingPrincipals(
	principals: readonly ResourceRef[] | undefined,
): readonly ResourceRef[] | undefined | null {
	if (principals === undefined) return undefined;
	try {
		if (!Array.isArray(principals)) return null;
		const length = Object.getOwnPropertyDescriptor(principals, "length")?.value;
		if (!Number.isInteger(length) || length < 1 || length > 1 + MAX_GROUP_PRINCIPALS) return null;
		const captured: ResourceRef[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(principals, String(index));
			if (!descriptor || !("value" in descriptor)) return null;
			const ref = captureRef(descriptor.value);
			if (!ref) return null;
			captured.push(ref);
		}
		return dedupeRefs(captured);
	} catch {
		return null;
	}
}

/**
 * Snapshot `listCandidates.memberRoles` once before any storage work. `undefined` means no role
 * filter was requested. `null` means the value is not a dense array of at most
 * `MAX_CANDIDATE_HINT_SIZE` valid opaque IDs, or reading it threw; first-party adapters answer
 * that with `RangeError`. Duplicates are dropped and first-seen order is kept.
 */
export function captureMemberRoleHint(value: unknown): readonly string[] | undefined | null {
	if (value === undefined) return undefined;
	try {
		if (!Array.isArray(value)) return null;
		const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (!Number.isInteger(length) || length < 0 || length > MAX_CANDIDATE_HINT_SIZE) return null;
		const captured: string[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor) || !validOpaqueId(descriptor.value)) return null;
			if (!captured.includes(descriptor.value)) captured.push(descriptor.value);
		}
		return Object.freeze(captured);
	} catch {
		return null;
	}
}

/** Read a reference's `type` and `id` once each, returning a frozen copy or `undefined`. */
export function captureRef(value: unknown): ResourceRef | undefined {
	try {
		if (value === null || typeof value !== "object") return undefined;
		const { type, id } = value as ResourceRef;
		if (!validOpaqueId(type) || !validOpaqueId(id)) return undefined;
		return Object.freeze({ type, id });
	} catch {
		return undefined;
	}
}
