/**
 * Governance session over a SQL store port. Compare-and-swap follows the store: an open request
 * that the foundation saved as applied moves open, then sealed, then applied in this transaction.
 * Approval rows do not bump the stored revision. Outcome rows are inserted after that transition.
 */
import { governanceFoundationOpaqueId } from "./governance-foundation-capture.js";
import type {
	GovernanceFoundationOutcomeLedger,
	GovernanceFoundationSealEvidence,
} from "./governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_LIMITS,
	type GovernanceFoundationCommandKind,
	type GovernanceFoundationDecisionRecord,
	type GovernanceFoundationOutcome,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
	type GovernanceFoundationRequestState,
} from "./governance-foundation-types.js";
import type {
	GovernanceFactSourceAttachment,
	GovernanceFactSourceQuery,
} from "./governance-session-facts.js";
import type { GovernanceRuleSnapshot, GovernanceSession } from "./governance.js";

export interface GovernanceSqlPresent {
	readonly request: GovernanceFoundationRequest;
	readonly ledger: GovernanceFoundationOutcomeLedger;
	readonly cas: number;
	readonly approvalKeys: ReadonlySet<string>;
	readonly outcomeKeys: ReadonlySet<string>;
	readonly hasConsent: boolean;
	/** The stored creation instant (database clock, epoch milliseconds). */
	readonly createdAt?: number;
}

export type GovernanceSqlLoad =
	| ({ readonly status: "present" } & GovernanceSqlPresent)
	| { readonly status: "absent" }
	| { readonly status: "unreadable" };

export type GovernanceSqlWrite = "ok" | "conflict" | "unavailable";
export type GovernanceSqlInsert = GovernanceSqlWrite | "duplicate";

export interface GovernanceSqlPort {
	now(): Promise<number | "unavailable">;
	restoreEpoch(): Promise<string | "pending" | "unavailable">;
	governingRule(
		tenantId: string,
		resourceId: string,
		command: GovernanceFoundationCommandKind,
		resourceType?: string,
		sharingRoles?: readonly string[],
		fieldSharingRoles?: readonly string[],
	): Promise<GovernanceRuleSnapshot | "clear" | "unavailable">;
	callerEligibility(): Promise<"eligible" | "ineligible" | "unavailable">;
	callerClosure(): Promise<readonly GovernanceFoundationRef[] | "unavailable">;
	ownerTransferGuards(
		resourceId: string,
		resourceType?: string,
	): Promise<
		| {
				readonly eligibility: "eligible" | "ineligible" | "unavailable";
				readonly guards: Readonly<Record<string, unknown>>;
		  }
		| "unavailable"
	>;
	/**
	 * Read described on GovernanceFactSourceQuery. "unavailable" if any source is missing.
	 * Not an allow. Do not read a live session.
	 */
	factSources(
		query: GovernanceFactSourceQuery,
	): Promise<GovernanceFactSourceAttachment | "unavailable">;
	load(requestId: string): Promise<GovernanceSqlLoad>;
	insertRequest(request: GovernanceFoundationRequest): Promise<GovernanceSqlWrite>;
	insertApproval(
		request: GovernanceFoundationRequest,
		decision: GovernanceFoundationDecisionRecord,
	): Promise<GovernanceSqlInsert>;
	insertConsent(request: GovernanceFoundationRequest): Promise<GovernanceSqlInsert>;
	transition(input: {
		readonly request: GovernanceFoundationRequest;
		readonly expectedCas: number;
		readonly to: GovernanceFoundationRequestState;
	}): Promise<GovernanceSqlWrite>;
	insertOutcome(outcome: GovernanceFoundationOutcome): Promise<GovernanceSqlInsert>;
	/** Locked policy and current witness used only to classify terminal fences. */
	terminalEvidence?(
		request: GovernanceFoundationRequest,
	): Promise<GovernanceFoundationSealEvidence | "unavailable">;
	sealEvidence(
		request: GovernanceFoundationRequest,
	): Promise<GovernanceFoundationSealEvidence | "unavailable">;
	commitEffect(
		request: GovernanceFoundationRequest,
		countedApprovers: readonly GovernanceFoundationRef[],
		reliedAuthorityExpiries?: readonly number[],
		recoveryOwner?: GovernanceFoundationRef,
	): Promise<"applied" | "unavailable" | "conflict">;
	/**
	 * At most `limit` request IDs of this tenant and `resourceType` strictly after `after`, ascending
	 * by code-unit (binary) order, optionally only those on `resource`. IDs only.
	 */
	scanRequestIds?(query: {
		readonly resourceType: string;
		readonly after?: string;
		readonly limit: number;
		readonly resource?: { readonly type: string; readonly id: string };
	}): Promise<readonly string[] | "unavailable">;
	/** As `GovernanceSession.governanceInspect`, for this attachment's resource type. */
	governanceInspect?(
		resource: { readonly type: string; readonly id: string },
		permission: string,
	): Promise<"allowed" | "denied" | "unavailable">;
}

/** The largest scan batch a SQL session asks its store for (plus one look-ahead row). */
const GOVERNANCE_SCAN_LIMIT = 500;

const OPEN_STEPS = ["sealed", "cancelled", "rejected", "refused", "void"] as const;
const SEALED_STEPS = ["applied", "void", "refused", "rejected"] as const;

function transitionSteps(
	from: GovernanceFoundationRequestState,
	to: GovernanceFoundationRequestState,
): readonly GovernanceFoundationRequestState[] | undefined {
	if (from === to) return [];
	if (from === "open" && to === "applied") return ["sealed", "applied"];
	if (from === "open" && (OPEN_STEPS as readonly string[]).includes(to)) return [to];
	if (from === "sealed" && (SEALED_STEPS as readonly string[]).includes(to)) return [to];
	return undefined;
}

/** Copy a host rule into the closed snapshot. Anything else is unreadable, never a clearance. */
export function captureGovernanceRule(
	value: unknown,
): GovernanceRuleSnapshot | "clear" | "unavailable" {
	if (value === "clear" || value === "unavailable") return value;
	if (value === null || typeof value !== "object") return "unavailable";
	const source = value as Record<string, unknown>;
	const policyRevision = source.policyRevision;
	const tenantRoleRevision = source.tenantRoleRevision;
	const governanceRuleId = source.governanceRuleId;
	const governanceRuleRevision = source.governanceRuleRevision;
	const threshold = source.threshold;
	if (
		!governanceFoundationOpaqueId(policyRevision) ||
		!governanceFoundationOpaqueId(tenantRoleRevision) ||
		!governanceFoundationOpaqueId(governanceRuleId) ||
		!governanceFoundationOpaqueId(governanceRuleRevision) ||
		typeof threshold !== "number" ||
		!Number.isSafeInteger(threshold) ||
		threshold < 0 ||
		threshold > GOVERNANCE_FOUNDATION_LIMITS.maxThreshold
	)
		return "unavailable";
	return Object.freeze({
		policyRevision,
		tenantRoleRevision,
		governanceRuleId,
		governanceRuleRevision,
		threshold,
	});
}

export function createGovernanceSqlSession(
	port: GovernanceSqlPort,
	/**
	 * The attachment's resource type, the one its route prefix classified. A stored request for
	 * another type (attachments can share one store) reads as absent, and a write that would reuse
	 * its id is refused.
	 */
	boundResourceType?: string,
): GovernanceSession {
	const otherType = (request: GovernanceFoundationRequest) =>
		boundResourceType !== undefined && request.payload.resource.type !== boundResourceType;
	const terminalEvidence = port.terminalEvidence;
	let resourceId: string | undefined;
	let resourceType: string | undefined;
	return {
		now: () => port.now(),
		restoreEpoch: () => port.restoreEpoch(),
		async governingRule(tenantId, id, command, type, sharingRoles, fieldSharingRoles) {
			resourceId = id;
			resourceType = type;
			return captureGovernanceRule(
				await port.governingRule(tenantId, id, command, type, sharingRoles, fieldSharingRoles),
			);
		},
		factSources: (query) => port.factSources(query),
		callerEligibility: () => port.callerEligibility(),
		callerClosure: () => port.callerClosure(),
		ownerTransferGuards: () =>
			resourceId === undefined
				? Promise.resolve("unavailable")
				: port.ownerTransferGuards(resourceId, resourceType),
		async load(requestId) {
			const loaded = await port.load(requestId);
			if (loaded.status !== "present") return loaded.status;
			// Out of this attachment's scope: absent for every public read (same answer as no request).
			if (otherType(loaded.request)) return "absent";
			return {
				request: loaded.request,
				ledger: loaded.ledger,
				...(loaded.createdAt === undefined ? {} : { createdAt: loaded.createdAt }),
			};
		},
		async save(request, ledger) {
			const first = await port.load(request.requestId);
			if (first.status === "unreadable") return "unavailable";
			if (first.status === "present" && otherType(first.request)) return "unavailable";
			if (first.status === "present" && first.request.payloadDigest !== request.payloadDigest)
				return "conflict";
			if (first.status === "absent") {
				const inserted = await port.insertRequest(request);
				if (inserted !== "ok") return inserted;
			}
			const loaded = first.status === "present" ? first : await port.load(request.requestId);
			if (loaded.status !== "present") return "unavailable";
			if (loaded.request.payloadDigest !== request.payloadDigest) return "conflict";
			const approvals = new Set(loaded.approvalKeys);
			for (const decision of request.decisions) {
				const key = `${decision.approver.type}\0${decision.approver.id}`;
				if (approvals.has(key)) continue;
				const added = await port.insertApproval(request, decision);
				if (added === "duplicate") {
					approvals.add(key);
					continue;
				}
				if (added !== "ok") return added;
			}
			if (request.ownerConsent && !loaded.hasConsent) {
				const added = await port.insertConsent(request);
				if (added !== "ok" && added !== "duplicate") return added;
			}
			const steps = transitionSteps(loaded.request.state, request.state);
			if (!steps) return "conflict";
			let cas = loaded.cas;
			for (const to of steps) {
				const moved = await port.transition({ request, expectedCas: cas, to });
				if (moved !== "ok") return moved;
				cas += 1;
			}
			const outcomes = new Set(loaded.outcomeKeys);
			for (const outcome of ledger) {
				const key = `${outcome.attempt}\0${outcome.kind}`;
				if (outcomes.has(key)) continue;
				const added = await port.insertOutcome(outcome);
				if (added === "duplicate") {
					outcomes.add(key);
					continue;
				}
				if (added !== "ok") return added;
			}
			return "ok";
		},
		...(terminalEvidence
			? {
					terminalEvidence: (request: GovernanceFoundationRequest) =>
						terminalEvidence.call(port, request),
				}
			: {}),
		sealEvidence: (request) => port.sealEvidence(request),
		async scanRequestIds(query) {
			const scan = port.scanRequestIds;
			if (typeof scan !== "function" || boundResourceType === undefined) return "unavailable";
			if (
				!Number.isSafeInteger(query.limit) ||
				query.limit < 1 ||
				query.limit > GOVERNANCE_SCAN_LIMIT ||
				(query.resource !== undefined && query.resource.type !== boundResourceType)
			)
				return query.resource !== undefined && query.resource.type !== boundResourceType
					? Object.freeze({ requestIds: Object.freeze([]), exhausted: true })
					: "unavailable";
			// One extra row says whether another follows, without a second round trip.
			const rows = await scan.call(port, {
				resourceType: boundResourceType,
				...(query.after === undefined ? {} : { after: query.after }),
				limit: query.limit + 1,
				...(query.resource === undefined ? {} : { resource: query.resource }),
			});
			if (rows === "unavailable" || rows.length > query.limit + 1) return "unavailable";
			return Object.freeze({
				requestIds: Object.freeze(rows.slice(0, query.limit)),
				exhausted: rows.length <= query.limit,
			});
		},
		governanceInspect: (resource, permission) =>
			typeof port.governanceInspect === "function" &&
			boundResourceType !== undefined &&
			resource.type === boundResourceType
				? port.governanceInspect(resource, permission)
				: Promise.resolve("unavailable"),
		commitEffect: (request, countedApprovers, reliedAuthorityExpiries, recoveryOwner) =>
			port.commitEffect(request, countedApprovers, reliedAuthorityExpiries, recoveryOwner),
	};
}
