/**
 * The narrowed sharing projection a governed seal reads and locks.
 *
 * A governed approve, reject or apply needs two kinds of owner, membership and identity rows:
 * every row stored on the resource's chain (the resource and its ancestors, whoever holds it),
 * and every row, anywhere in the tenant, held by a principal in a relevant party's closure (actor,
 * requester, recorded deciders, consenting owner, target and the resource's owner). Nothing else
 * changes a proof, a guard or the assignment bound, so nothing else is read or locked.
 *
 * Chain rows are read in full, up to `GOVERNANCE_PROJECTION_ROW_CAP`. A principal's rows off the
 * chain are bounded per table: owner rows only say which types it owns, so one row per table is
 * read; member and identity rows only matter up to the binding bound, so at most
 * `GOVERNANCE_PRINCIPAL_ROW_LIMIT` are read. The chain read, the off-chain read and the
 * subject-only group probe are disjoint by predicate, so no row is counted twice and none is
 * deduplicated away.
 *
 * The facts builder, the lock step and the projection reader share one plan. The adapter discovers
 * the chain, the parties and their closures, locks owners before members in physical table order
 * and in (resource, subject) row order inside each table, and rechecks after locking. A plan that
 * grew is saved and the attempt restarts, so the next attempt locks the union first. Pure: SQL,
 * transactions and locks stay in each adapter. Internal: reached through
 * `@rolebook/sharing/internal/transaction-runtime`.
 */
import type {
	GovernanceFoundationRef,
	GovernanceFoundationRequest,
} from "./governance-foundation-types.js";
import { MAX_BINDING_ASSIGNMENTS } from "./hierarchy-inheritance.js";

type Ref = { readonly type: string; readonly id: string };

/**
 * Chain rows one narrowed projection scan may read: owner, member and identity rows stored on the
 * resource and its ancestors, whoever holds them. A chain that holds more is unavailable, never
 * truncated. Rows a party holds elsewhere are bounded per principal instead
 * (`GOVERNANCE_PRINCIPAL_ROW_LIMIT`), so a party with many rows off the chain never makes a seal
 * unavailable: it is counted and refused over the binding bound like any other.
 */
export const GOVERNANCE_PROJECTION_ROW_CAP = 4096;

/**
 * Off-chain member or identity rows read per principal and table. Core's binding bound is 256, so
 * 257 rows are enough to prove the principal's count is over it (`NOT_GRANTED`, an approver not
 * counted); fewer rows are all of them. Every decision that reads an individual off-chain row is
 * taken only within that bound, so the rows past it never change an answer.
 */
export const GOVERNANCE_PRINCIPAL_ROW_LIMIT = MAX_BINDING_ASSIGNMENTS + 1;

/**
 * Group-held identity rows read for subject-only evidence. Core's binding bound is 256, so 257 rows
 * are enough to prove a party's possible count is over it; fewer rows are all of them.
 */
export const GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT = MAX_BINDING_ASSIGNMENTS + 1;

/** One deterministic acquisition plan: sorted, distinct chain scopes and closure subjects. */
export interface GovernanceProjectionPlan {
	/** The resource and its ancestors, in `(type, id)` code-unit order. */
	readonly scopes: readonly Ref[];
	/** Every principal of every relevant party's closure, in `(type, id)` code-unit order. */
	readonly subjects: readonly Ref[];
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function compareRef(left: Ref, right: Ref): number {
	return compareText(left.type, right.type) || compareText(left.id, right.id);
}

function refKey(ref: Ref): string {
	return JSON.stringify([ref.type, ref.id]);
}

function sortedDistinct(refs: Iterable<Ref>): Ref[] | "unavailable" {
	const byKey = new Map<string, Ref>();
	for (const ref of refs) {
		if (ref.type.length === 0 || ref.id.length === 0) return "unavailable";
		const key = refKey(ref);
		if (!byKey.has(key)) byKey.set(key, Object.freeze({ type: ref.type, id: ref.id }));
	}
	return [...byKey.values()].sort(compareRef);
}

/**
 * The plan for one resource: its chain, and the closures of the parties the seal relies on. A party
 * whose closure is unreadable contributes itself; the seal then answers for it unavailable, so
 * that subject's own rows are still the only ones it needs. An empty reference is unavailable.
 */
export function governanceProjectionPlan(input: {
	readonly resource: Ref;
	readonly parents: readonly Ref[];
	readonly closures: readonly (readonly Ref[])[];
}): GovernanceProjectionPlan | "unavailable" {
	const scopes = sortedDistinct([input.resource, ...input.parents]);
	const subjects = sortedDistinct(input.closures.flat());
	if (scopes === "unavailable" || subjects === "unavailable") return "unavailable";
	return Object.freeze({ scopes: Object.freeze(scopes), subjects: Object.freeze(subjects) });
}

/** Whether every scope and subject `needed` names is already in `held`. */
export function governanceProjectionPlanCovers(
	held: GovernanceProjectionPlan,
	needed: GovernanceProjectionPlan,
): boolean {
	const scopes = new Set(held.scopes.map(refKey));
	const subjects = new Set(held.subjects.map(refKey));
	return (
		needed.scopes.every((scope) => scopes.has(refKey(scope))) &&
		needed.subjects.every((subject) => subjects.has(refKey(subject)))
	);
}

/** Both plans' scopes and subjects, in the same deterministic order. */
export function governanceProjectionPlanUnion(
	left: GovernanceProjectionPlan,
	right: GovernanceProjectionPlan,
): GovernanceProjectionPlan {
	return Object.freeze({
		scopes: Object.freeze(sortedDistinct([...left.scopes, ...right.scopes]) as Ref[]),
		subjects: Object.freeze(sortedDistinct([...left.subjects, ...right.subjects]) as Ref[]),
	});
}

/** The chain ids of one resource type, sorted: the scopes one owner or member table stores. */
export function governanceProjectionScopeIds(
	plan: GovernanceProjectionPlan,
	resourceType: string,
): readonly string[] {
	return plan.scopes.filter((scope) => scope.type === resourceType).map((scope) => scope.id);
}

/**
 * The parties a stored request's seal relies on: requester, target, the prior owner of a transfer,
 * the consenting owner, and every recorded decider. Duplicates are kept; plans deduplicate.
 */
export function governanceRequestParties(
	request: GovernanceFoundationRequest,
): readonly GovernanceFoundationRef[] {
	const parties: GovernanceFoundationRef[] = [request.requester, request.payload.target];
	if (request.payload.command === "transferOwnership") parties.push(request.payload.prior.owner);
	if (request.ownerConsent) parties.push(request.ownerConsent.owner);
	for (const decision of request.decisions) parties.push(decision.approver);
	return parties;
}

/**
 * The chain-row budget of one narrowed scan. `limit` is the `LIMIT` a chain read passes (one past
 * what is left, so an overflow is seen without reading the rest); `take` records the chain rows a
 * read returned and answers whether the scan is still within the cap. Off-chain rows are bounded
 * per principal and never taken from it.
 */
export interface GovernanceProjectionBudget {
	limit(): number;
	take(rows: number): boolean;
}

export function createGovernanceProjectionBudget(
	cap: number = GOVERNANCE_PROJECTION_ROW_CAP,
): GovernanceProjectionBudget {
	let used = 0;
	return {
		limit: () => Math.max(cap - used, 0) + 1,
		take(rows) {
			used += rows;
			return used <= cap;
		},
	};
}
