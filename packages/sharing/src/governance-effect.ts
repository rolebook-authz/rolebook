/**
 * Build the sharing mutation for a sealed governance request. The idempotency key and the
 * audit id are the execution key. A fingerprint or audit id that the adapter would reject is
 * omitted so the caller treats the effect as unavailable and writes nothing. So is a grant or role
 * change whose membership expiry is not after the effect instant: like the direct path's
 * `MEMBERSHIP_EXPIRY_INVALID`, a governed effect never commits an already-expired membership.
 */
import type { ResourceRef } from "@rolebook/core";
import {
	commandFingerprintPayload,
	validAuditEventId,
	type CapturedSharingCommand,
} from "./commands.js";
import { validEpochMs } from "./epoch.js";
import { fingerprint } from "./fingerprint.js";
import type {
	GovernanceFoundationPayload,
	GovernanceFoundationRequest,
} from "./governance-foundation-types.js";
import type { ExpectedPolicy } from "./policy-store.js";
import type { AdapterMutation, ApplyMutationRequest, SharingAuditEvent } from "./types.js";

import { GOVERNANCE_FOUNDATION_LIMITS } from "./governance-foundation-types.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";

export const MAX_GOVERNED_ENROLLED_SEEDS = GOVERNANCE_FOUNDATION_LIMITS.maxDecisions + 3;
export const MAX_GOVERNED_ENROLLED_PRINCIPALS =
	MAX_GOVERNED_ENROLLED_SEEDS * GOVERNANCE_FOUNDATION_LIMITS.maxClosure;
export function governedEnrolledEffectSeeds(
	input: Pick<ApplyMutationRequest, "actor" | "mutation" | "requiredEligibleSubjects">,
	owner: { readonly type: string; readonly id: string } | undefined,
): readonly {
	readonly subject: { readonly type: string; readonly id: string };
	readonly role: "actor" | "target";
}[] {
	const seeds: { subject: { type: string; id: string }; role: "actor" | "target" }[] = [];
	const seen = new Set<string>();
	const add = (
		subject: { readonly type: string; readonly id: string } | undefined,
		role: "actor" | "target",
	) => {
		if (!subject || subject.type.length === 0 || subject.id.length === 0) return;
		const id = JSON.stringify([subject.type, subject.id]);
		if (seen.has(id)) return;
		seen.add(id);
		seeds.push({ subject: { type: subject.type, id: subject.id }, role });
	};
	add(input.actor, "actor");
	const mutation = input.mutation;
	if (
		mutation.kind === "grantRole" ||
		mutation.kind === "changeRole" ||
		mutation.kind === "revokeMember"
	)
		add(mutation.subject, "target");
	else if (mutation.kind === "transferOwnership") {
		add(mutation.to, "target");
		add(owner, "target");
	}
	for (const subject of input.requiredEligibleSubjects) add(subject, "target");
	if (seeds.length > MAX_GOVERNED_ENROLLED_SEEDS) throw new HierarchyUnavailableError("corrupt");
	return seeds;
}

const AUDIT_ACTION = {
	grantRole: "member.granted",
	changeRole: "member.role_changed",
	revokeMember: "member.revoked",
	transferOwnership: "ownership.transferred",
} as const;

function ref(subject: { readonly type: string; readonly id: string }): ResourceRef {
	return { type: subject.type, id: subject.id };
}

function uniqueRefs(refs: readonly ResourceRef[]): readonly ResourceRef[] {
	const seen = new Set<string>();
	const result: ResourceRef[] = [];
	for (const item of refs) {
		const key = `${item.type}\0${item.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(item);
	}
	return result;
}

function instant(value: number): Date | undefined {
	if (!validEpochMs(value) || value < 0) return undefined;
	return new Date(value);
}

function captured(
	payload: GovernanceFoundationPayload,
	key: string,
): CapturedSharingCommand | undefined {
	const resource = ref(payload.resource);
	const subject = ref(payload.target);
	switch (payload.command) {
		case "grantRole":
			if (payload.expiresAt !== null && instant(payload.expiresAt) === undefined) return undefined;
			return {
				kind: "grantRole",
				resource,
				subject,
				role: payload.role,
				idempotencyKey: key,
				...(payload.expiresAt === null ? {} : { expiresAt: payload.expiresAt }),
			};
		case "changeRole":
			if (payload.expiresAt !== null && instant(payload.expiresAt) === undefined) return undefined;
			return {
				kind: "changeRole",
				resource,
				subject,
				role: payload.role,
				expiresAt: payload.expiresAt === null ? null : payload.expiresAt,
				idempotencyKey: key,
			};
		case "revokeMember":
			return { kind: "revokeMember", resource, subject, idempotencyKey: key };
		case "transferOwnership":
			return {
				kind: "transferOwnership",
				resource,
				to: subject,
				idempotencyKey: key,
				...(payload.formerOwner.mode === "role"
					? { formerOwnerRole: payload.formerOwner.role }
					: {}),
			};
		default:
			return undefined;
	}
}

function mutationOf(payload: GovernanceFoundationPayload): AdapterMutation | undefined {
	const subject = ref(payload.target);
	switch (payload.command) {
		case "grantRole": {
			const expiresAt = payload.expiresAt === null ? undefined : instant(payload.expiresAt);
			if (payload.expiresAt !== null && expiresAt === undefined) return undefined;
			return {
				kind: "grantRole",
				subject,
				role: payload.role,
				...(expiresAt === undefined ? {} : { expiresAt }),
			};
		}
		case "changeRole": {
			if (payload.expiresAt === null)
				return { kind: "changeRole", subject, role: payload.role, expiresAt: null };
			const expiresAt = instant(payload.expiresAt);
			if (expiresAt === undefined) return undefined;
			return { kind: "changeRole", subject, role: payload.role, expiresAt };
		}
		case "revokeMember":
			return { kind: "revokeMember", subject };
		case "transferOwnership":
			return {
				kind: "transferOwnership",
				to: subject,
				...(payload.formerOwner.mode === "role"
					? { formerOwnerRole: payload.formerOwner.role }
					: {}),
			};
		default:
			return undefined;
	}
}

/**
 * Whether a grant's or role change's membership expiry still lies after `now`. A permanent
 * membership (`null`) and every other command are always live; an unreadable instant is not.
 */
export function governanceMembershipExpiryLive(
	payload: GovernanceFoundationPayload,
	now: number,
): boolean {
	if (payload.command !== "grantRole" && payload.command !== "changeRole") return true;
	if (payload.expiresAt === null) return true;
	if (!Number.isSafeInteger(now) || now < 0 || !validEpochMs(payload.expiresAt)) return false;
	return payload.expiresAt > now;
}

export function governanceEffectRequest(input: {
	readonly request: GovernanceFoundationRequest;
	/** The caller who is applying. Audit authorship follows this subject, not the stored requester. */
	readonly actor: ResourceRef;
	/** Owner or sponsor subjects rechecked with the target. The stored requester is not implied. */
	readonly checkedSubjects?: readonly ResourceRef[];
	readonly expectedResourceVersion: string;
	readonly expectedSharingRevision: string;
	readonly occurredAt: number;
	readonly reliedAuthorityExpiries?: readonly number[];
	readonly expectedPolicy?: ExpectedPolicy;
}): ApplyMutationRequest | undefined {
	const execution = input.request.execution;
	const occurredAt = instant(input.occurredAt);
	if (
		!execution ||
		!occurredAt ||
		!validAuditEventId(execution.executionKey) ||
		!validAuditEventId(input.request.requestId)
	)
		return undefined;
	if (!governanceMembershipExpiryLive(input.request.payload, input.occurredAt)) return undefined;
	const command = captured(input.request.payload, execution.executionKey);
	const mutation = mutationOf(input.request.payload);
	if (!command || !mutation) return undefined;
	const idempotencyFingerprint = fingerprint(
		commandFingerprintPayload({ tenantId: input.request.tenantId, actor: input.actor }, command),
	);
	if (!idempotencyFingerprint) return undefined;
	const audit: SharingAuditEvent = {
		id: execution.executionKey,
		tenantId: input.request.tenantId,
		resourceType: input.request.payload.resource.type,
		resourceId: input.request.payload.resource.id,
		actor: input.actor,
		action: AUDIT_ACTION[input.request.payload.command],
		subject: ref(input.request.payload.target),
		occurredAt,
		idempotencyKey: execution.executionKey,
	};
	return {
		tenantId: input.request.tenantId,
		resourceId: input.request.payload.resource.id,
		expectedResourceVersion: input.expectedResourceVersion,
		expectedSharingRevision: input.expectedSharingRevision,
		actor: input.actor,
		// A revoked member need not be eligible any more (see the seal's target check).
		requiredEligibleSubjects: uniqueRefs([
			input.actor,
			...(input.request.payload.command === "revokeMember"
				? []
				: [ref(input.request.payload.target)]),
			...(input.checkedSubjects ?? []).map(ref),
		]),
		mutation,
		audit,
		idempotencyKey: execution.executionKey,
		idempotencyFingerprint,
		...(input.expectedPolicy ? { expectedPolicy: input.expectedPolicy } : {}),
		...(input.reliedAuthorityExpiries === undefined
			? {}
			: { reliedAuthorityExpiries: input.reliedAuthorityExpiries }),
	};
}
