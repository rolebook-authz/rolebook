/**
 * Test-only in-memory hierarchy store session shared by the core engine suites: one map per table,
 * no concurrency (that is the SQL suites' job). Every call is appended to `log`.
 */
import { HierarchyUnavailableError } from "../src/hierarchy-structure.js";
import type {
	HierarchyAdmissionRow,
	HierarchyLinkRow,
	HierarchyRef,
	HierarchyStoreSession,
} from "../src/internal/transaction-runtime.js";

export const key = (r: HierarchyRef) => `${r.type}\u0000${r.id}`;

/** Test-only in-memory session: one map per table, no concurrency (that is the SQL suites' job). */
export function memorySession() {
	const barriers = new Map<string, { revision: bigint; enrollment: string | null }>();
	const admissions = new Map<string, HierarchyAdmissionRow>();
	const hierarchy = new Map<string, bigint>();
	const links = new Map<string, Map<string, HierarchyLinkRow>>();
	const tenantLinks = (tenantId: string) => {
		let map = links.get(tenantId);
		if (!map) {
			map = new Map();
			links.set(tenantId, map);
		}
		return map;
	};
	const log: string[] = [];
	const session: HierarchyStoreSession = {
		async ensureBarrier(tenantId, mode) {
			log.push(`B:${mode}:${tenantId}`);
			const current = barriers.get(tenantId) ?? { revision: 0n, enrollment: null };
			if (mode === "exclusive") current.revision += 1n;
			barriers.set(tenantId, current);
			return { revision: String(current.revision), enrollmentLifecycle: current.enrollment };
		},
		async markBarrierEnrolled(tenantId, lifecycleGeneration) {
			const current = barriers.get(tenantId);
			if (current) current.enrollment = lifecycleGeneration;
		},
		async readAdmission(tenantId, lock) {
			log.push(`A:${lock}:${tenantId}`);
			return admissions.get(tenantId);
		},
		async insertAdmission(value) {
			if (admissions.has(value.tenantId)) throw new HierarchyUnavailableError("lifecycle_mismatch");
			// Unbound until enrollment's G/T slot binds the issuer (rejected below if never bound).
			admissions.set(value.tenantId, {
				...value,
				protectedBatchReceiptFloor: 2,
				receiptBootstrapDigest: null,
				policyIssuer: { policyStoreId: "", controlProfileId: "" },
				activeDigest: "",
				catalogGeneration: "",
			});
		},
		async bindAdmissionPolicy(tenantId, identity) {
			const current = admissions.get(tenantId);
			if (!current || current.policyIssuer.policyStoreId !== "") return false;
			admissions.set(tenantId, {
				...current,
				policyGeneration: identity.activeGeneration,
				tenantRolesRevision: identity.tenantRolesRevision,
				policyIssuer: {
					policyStoreId: identity.policyStoreId,
					controlProfileId: identity.controlProfileId,
				},
				activeDigest: identity.activeDigest,
				catalogGeneration: identity.catalogGeneration,
			});
			return true;
		},
		async updateAdmissionLifecycle(input) {
			const current = admissions.get(input.tenantId);
			if (!current || current.lifecycleGeneration !== input.expectedLifecycleGeneration)
				return false;
			admissions.set(input.tenantId, {
				...current,
				...(input.state === "quarantined"
					? { lastAdmittedLifecycleGeneration: null, lastAdmittedReceiptDigest: null }
					: {}),
				state: input.state,
				resumes: input.resumes,
				lifecycleGeneration: input.lifecycleGeneration,
				quarantine: input.quarantine,
			});
			return true;
		},
		async advanceHierarchyRevision(tenantId) {
			log.push(`H:${tenantId}`);
			const next = (hierarchy.get(tenantId) ?? 0n) + 1n;
			hierarchy.set(tenantId, next);
			return String(next);
		},
		async readLink(tenantId, r) {
			return tenantLinks(tenantId).get(key(r));
		},
		async highestChildHeight(tenantId, parent) {
			let best: number | undefined;
			for (const link of tenantLinks(tenantId).values()) {
				if (link.parent && link.parent.type === parent.type && link.parent.id === parent.id)
					best = best === undefined ? link.subtreeHeight : Math.max(best, link.subtreeHeight);
			}
			return best;
		},
		async insertLink(tenantId, value) {
			tenantLinks(tenantId).set(key(value.ref), {
				type: value.ref.type,
				id: value.ref.id,
				parent: value.parent,
				subtreeHeight: 0,
				linkRevision: value.linkRevision,
			});
		},
		async setLinkParent(tenantId, r, parent, linkRevision) {
			const current = tenantLinks(tenantId).get(key(r));
			if (current) tenantLinks(tenantId).set(key(r), { ...current, parent, linkRevision });
		},
		async setLinkHeight(tenantId, r, height) {
			const current = tenantLinks(tenantId).get(key(r));
			if (current) tenantLinks(tenantId).set(key(r), { ...current, subtreeHeight: height });
		},
		async deleteLink(tenantId, r) {
			tenantLinks(tenantId).delete(key(r));
		},
	};
	return { session, admissions, barriers, links: tenantLinks, log };
}
