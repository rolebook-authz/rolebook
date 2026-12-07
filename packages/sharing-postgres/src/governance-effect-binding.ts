import type { GovernanceBinding } from "@rolebook/sharing";
import {
	inheritedInvitationOptIn,
	type GovernanceDirectGate,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { PostgresAdapterContext } from "./statements.js";

interface PostgresEvidenceProfile {
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
}

interface PostgresBoundResource {
	readonly executor: object;
	readonly policyFence: object | undefined;
	readonly identity: object;
	readonly gates: Set<GovernanceDirectGate>;
	context?: PostgresAdapterContext;
	evidence?: PostgresEvidenceProfile | "ambiguous";
}

const resources = new WeakMap<object, Map<string, PostgresBoundResource>>();

function slotsFor(binding: object): Map<string, PostgresBoundResource> {
	let slots = resources.get(binding);
	if (!slots) {
		slots = new Map();
		resources.set(binding, slots);
	}
	return slots;
}

function sameStorage(left: PostgresAdapterContext, right: PostgresAdapterContext): boolean {
	return (
		left.sql === right.sql &&
		left.options.executor === right.options.executor &&
		left.options.fencePolicy === right.options.fencePolicy &&
		left.resourceTable === right.resourceTable &&
		left.writerBarrier?.profileId === right.writerBarrier?.profileId &&
		left.memberTable === right.memberTable &&
		left.ownerTable === right.ownerTable &&
		left.descriptor.resourceType === right.descriptor.resourceType
	);
}

function sameRoleMap(
	left: Readonly<Record<string, string>>,
	right: Readonly<Record<string, string>>,
): boolean {
	const leftKeys = Object.keys(left);
	if (leftKeys.length !== Object.keys(right).length) return false;
	return leftKeys.every((key) => right[key] === left[key]);
}

function evidenceProfile(input: {
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
}): PostgresEvidenceProfile {
	if (input.ownershipRole.length === 0)
		throw new TypeError("governance ownership role is required");
	const memberRoles: Record<string, string> = {};
	for (const [role, policyRole] of Object.entries(input.memberRoles)) {
		if (role.length === 0 || policyRole.length === 0)
			throw new TypeError("governance member roles must be named");
		memberRoles[role] = policyRole;
	}
	return { memberRoles: Object.freeze(memberRoles), ownershipRole: input.ownershipRole };
}

function mergeEvidence(
	current: PostgresEvidenceProfile | "ambiguous" | undefined,
	next: PostgresEvidenceProfile,
): PostgresEvidenceProfile | "ambiguous" {
	if (current === undefined) return next;
	if (current === "ambiguous") return "ambiguous";
	if (
		current.ownershipRole !== next.ownershipRole ||
		!sameRoleMap(current.memberRoles, next.memberRoles)
	)
		return "ambiguous";
	return current;
}

/** Claim one resource type on a binding. Another executor, fence, or identity for that type fails. */
export function registerPostgresGovernanceResource(
	binding: GovernanceBinding,
	input: {
		readonly resourceType: string;
		readonly gate: GovernanceDirectGate;
		readonly memberRoles: Readonly<Record<string, string>>;
		readonly ownershipRole: string;
	},
): void {
	if (input.resourceType.length === 0) throw new TypeError("governance resource type is required");
	inheritedInvitationOptIn(binding);
	const evidence = evidenceProfile(input);
	const slots = slotsFor(binding);
	const existing = slots.get(input.resourceType);
	if (existing) {
		if (
			existing.executor !== binding.executor ||
			existing.policyFence !== binding.policyFence ||
			existing.identity !== binding.identity
		)
			throw new TypeError("governance resource binding does not match the attachment");
		existing.gates.add(input.gate);
		existing.evidence = mergeEvidence(existing.evidence, evidence);
		return;
	}
	slots.set(input.resourceType, {
		executor: binding.executor,
		policyFence: binding.policyFence,
		identity: binding.identity,
		gates: new Set([input.gate]),
		evidence,
	});
}

/**
 * Bind this adapter tables to the resource type claimed by the attachment.
 * The same storage may bind again. A different adapter, executor, fence, or gate may not.
 */
export function bindPostgresGovernanceEffect(
	binding: GovernanceBinding,
	context: PostgresAdapterContext,
): void {
	inheritedInvitationOptIn(binding);
	const resourceType = context.descriptor.resourceType;
	const existing = resources.get(binding)?.get(resourceType);
	if (!existing) throw new TypeError("governance adapter has no resource binding");
	if (
		context.sql !== existing.executor ||
		context.options.executor !== existing.executor ||
		binding.executor !== existing.executor
	)
		throw new TypeError("governance binding executor does not match the sharing adapter");
	if (
		context.options.fencePolicy !== existing.policyFence ||
		binding.policyFence !== existing.policyFence
	)
		throw new TypeError("governance binding policy fence does not match the sharing adapter");
	if (binding.identity !== existing.identity)
		throw new TypeError("governance binding identity does not match the sharing adapter");
	const gate = context.options.governanceGate;
	if (!gate || !existing.gates.has(gate))
		throw new TypeError("governance gate does not match the resource binding");
	if (existing.context) {
		if (existing.context === context || sameStorage(existing.context, context)) return;
		throw new TypeError("governance resource is already bound to a different adapter");
	}
	existing.context = context;
}

export function postgresGovernanceEffectContext(
	binding: GovernanceBinding,
	resourceType: string,
): PostgresAdapterContext | undefined {
	const existing = resources.get(binding)?.get(resourceType);
	const context = existing?.context;
	if (!existing || !context) return undefined;
	if (
		context.descriptor.resourceType !== resourceType ||
		context.sql !== existing.executor ||
		context.options.executor !== existing.executor ||
		context.options.fencePolicy !== existing.policyFence ||
		binding.executor !== existing.executor ||
		binding.policyFence !== existing.policyFence ||
		binding.identity !== existing.identity ||
		!context.options.governanceGate ||
		!existing.gates.has(context.options.governanceGate)
	)
		return undefined;
	return context;
}

/**
 * Participating resource profiles other than `primaryType`.
 * Tables stay in the adapter's identifier form. A claimed type with no bound adapter,
 * or two gates that name different role maps, is unavailable rather than an empty list.
 */
export function postgresGovernanceSourceProfiles(
	binding: GovernanceBinding,
	primaryType: string,
):
	| readonly {
			readonly resourceType: string;
			readonly memberTable: string;
			readonly ownerTable: string;
			readonly memberRoles: Readonly<Record<string, string>>;
			readonly ownershipRole: string;
			/** The source adapter's own group subject types: its rows are classified by them. */
			readonly groupSubjectTypes: ReadonlySet<string>;
			/** The SQL type of the source tables' `resource_id`. */
			readonly resourceSqlType: PostgresAdapterContext["resourceSqlType"];
	  }[]
	| "unavailable" {
	const slots = resources.get(binding);
	if (!slots) return [];
	const profiles: {
		readonly resourceType: string;
		readonly memberTable: string;
		readonly ownerTable: string;
		readonly memberRoles: Readonly<Record<string, string>>;
		readonly ownershipRole: string;
		readonly groupSubjectTypes: ReadonlySet<string>;
		readonly resourceSqlType: PostgresAdapterContext["resourceSqlType"];
	}[] = [];
	for (const [resourceType, slot] of slots) {
		if (resourceType === primaryType) continue;
		if (
			slot.executor !== binding.executor ||
			slot.policyFence !== binding.policyFence ||
			slot.identity !== binding.identity
		)
			return "unavailable";
		const context = postgresGovernanceEffectContext(binding, resourceType);
		const evidence = slot.evidence;
		if (!context || evidence === undefined || evidence === "ambiguous") return "unavailable";
		profiles.push({
			resourceType: context.descriptor.resourceType,
			memberTable: context.memberTable,
			ownerTable: context.ownerTable,
			memberRoles: evidence.memberRoles,
			ownershipRole: evidence.ownershipRole,
			groupSubjectTypes: context.groupSubjectTypes,
			resourceSqlType: context.resourceSqlType,
		});
	}
	return profiles;
}

export interface PostgresGovernanceOutbox {
	readonly tablePrefix: string;
	readonly environmentId: string;
}

const outboxes = new WeakMap<object, PostgresGovernanceOutbox>();

/** Register the deliverable journal for one governance binding. Not an authorization flag. */
export function bindPostgresGovernanceOutbox(
	binding: object,
	outbox: PostgresGovernanceOutbox,
): void {
	if (outboxes.has(binding)) throw new TypeError("governance outbox is already bound");
	outboxes.set(binding, outbox);
}

export function postgresGovernanceOutbox(binding: object): PostgresGovernanceOutbox | undefined {
	return outboxes.get(binding);
}
