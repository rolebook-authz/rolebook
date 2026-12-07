/**
 * Test-only in-memory C1 `HierarchyControlSession` (receipt J, verifier progress, inventory, H
 * revision, bounded link scan) layered on the shared memory store session. Every rank-relevant
 * call is appended to `trace`; the SQL suites own real locking and concurrency.
 */
import type {
	ControlReceiptRow,
	HierarchyControlSession,
	HierarchyLinkRow,
	HierarchyRef,
	InventoryProgress,
	VerifierProgressRow,
} from "../src/internal/transaction-runtime.js";
import { key, memorySession } from "./hierarchy-memory-session.js";

export interface MemoryMembership {
	readonly prefix: string;
	readonly resourceId: string;
	readonly subjectType: string;
	readonly subjectId: string;
	readonly role: string;
}

export function memoryControlSession(controlProfileId: string) {
	const memory = memorySession();
	const base = memory.session;
	const trace: string[] = [];
	const hRevision = new Map<string, bigint>();
	const inventory = new Map<string, InventoryProgress>();
	const baselines = new Map<
		string,
		NonNullable<Awaited<ReturnType<HierarchyControlSession["readAuthoritySemantics"]>>>
	>();
	const receipts = new Map<string, ControlReceiptRow | "malformed">();
	const progress = new Map<string, VerifierProgressRow | "malformed">();
	const state = {
		families: [] as readonly {
			sharingTablePrefix: string;
			resourceType: string;
			descriptorBinding: string;
		}[],
		memberships: [] as MemoryMembership[],
		/** Inject a malformed inventory/registry read. */
		malformedInventory: false,
		malformedRegistry: false,
		/** Force the next progress CAS to fail (another writer). */
		failProgressWrite: false,
		/** Return more rows than requested from the scans (defensive budget checks). */
		overscan: false,
		/** H revision read returns a non-canonical value. */
		reads: 0,
	};
	const receiptKey = (tenantId: string, idempotencyKey: string) =>
		JSON.stringify([tenantId, idempotencyKey]);
	const physical = new Map<string, Map<string, { ref: HierarchyRef; initialized: boolean }>>();
	function putResource(tenantId: string, ref: HierarchyRef, initialized = true) {
		const rows = physical.get(tenantId) ?? new Map();
		rows.set(key(ref), { ref, initialized });
		physical.set(tenantId, rows);
	}
	const placement = {
		async unplacedResource(tenantId: string) {
			const rows = physical.get(tenantId);
			const links = memory.links(tenantId);
			if (rows) for (const [id, { ref }] of rows) if (!links.has(id)) return ref.type;
			for (const [id, ref] of links) if (!rows?.has(id)) return ref.type;
			return undefined;
		},
		async uninitializedResource(tenantId: string) {
			for (const row of physical.get(tenantId)?.values() ?? [])
				if (!row.initialized) return row.ref.type;
			return undefined;
		},
		async lockInitializedResource(tenantId: string, ref: HierarchyRef) {
			trace.push(`R S ${key(ref)}`);
			return physical.get(tenantId)?.get(key(ref))?.initialized === true;
		},
	};
	const session: HierarchyControlSession = {
		...base,
		async ensureBarrier(tenantId, mode) {
			trace.push(mode === "exclusive" ? "B X" : "B S");
			return base.ensureBarrier(tenantId, mode);
		},
		async readAdmission(tenantId, lock) {
			trace.push(lock === "update" ? "A X" : lock === "share" ? "A S" : "A");
			return base.readAdmission(tenantId, lock);
		},
		async insertAdmission(row) {
			trace.push("effect:insertAdmission");
			return base.insertAdmission(row);
		},
		async markBarrierEnrolled(tenantId, lifecycle) {
			trace.push("effect:markBarrier");
			return base.markBarrierEnrolled(tenantId, lifecycle);
		},
		async bindAdmissionPolicy(tenantId, identity) {
			trace.push("effect:bindIssuer");
			return base.bindAdmissionPolicy(tenantId, identity);
		},
		async updateAdmissionLifecycle(input) {
			trace.push("effect:lifecycle");
			return base.updateAdmissionLifecycle(input);
		},
		async advanceHierarchyRevision(tenantId) {
			trace.push("effect:H+");
			const next = (hRevision.get(tenantId) ?? 0n) + 1n;
			hRevision.set(tenantId, next);
			await base.advanceHierarchyRevision(tenantId);
			return String(next);
		},
		async readLink(tenantId, ref) {
			state.reads += 1;
			return base.readLink(tenantId, ref);
		},
		async highestChildHeight(tenantId, parent) {
			state.reads += 1;
			return base.highestChildHeight(tenantId, parent);
		},
		async setLinkHeight(tenantId, ref, height) {
			trace.push("effect:height");
			return base.setLinkHeight(tenantId, ref, height);
		},
		controlProfileId,
		async listRegisteredRelations() {
			trace.push("registry");
			return state.malformedRegistry ? "malformed" : state.families;
		},
		async scanMembershipRows(relation, tenantId, after, limit) {
			trace.push(`scan:${relation.sharingTablePrefix}`);
			const order = (row: MemoryMembership) =>
				JSON.stringify([row.resourceId, row.subjectType, row.subjectId]);
			const rows = state.memberships
				.filter((row) => row.prefix === relation.sharingTablePrefix && tenantId !== "")
				.sort((a, b) => (order(a) < order(b) ? -1 : 1))
				.filter(
					(row) =>
						after === null ||
						order(row) > JSON.stringify([after.resourceId, after.subjectType, after.subjectId]),
				);
			return rows.slice(0, state.overscan ? limit + 1 : limit);
		},
		async readInventory(tenantId) {
			if (state.malformedInventory) return "malformed";
			return inventory.get(tenantId);
		},
		async writeInventory(value) {
			trace.push("effect:inventory");
			inventory.set(value.tenantId, value);
		},
		async deleteInventory(tenantId) {
			trace.push("effect:deleteInventory");
			inventory.delete(tenantId);
		},
		async readAuthoritySemantics(tenant, generation) {
			return baselines.get(receiptKey(tenant, generation));
		},
		async activateAdmission(input) {
			trace.push("effect:activate");
			const current = memory.admissions.get(input.tenantId);
			if (
				baselines.has(receiptKey(input.tenantId, input.lifecycleGeneration)) ||
				!current ||
				current.state !== "building" ||
				current.membershipRevision !== input.expectedMembershipRevision ||
				(current.lastAdmittedLifecycleGeneration ?? null) !== input.expectedPriorGeneration ||
				(current.lastAdmittedReceiptDigest ?? null) !== input.expectedPriorDigest ||
				inventory.get(input.tenantId)?.scopeDigest !== input.expectedScopeDigest ||
				current.lifecycleGeneration !== input.expectedLifecycleGeneration
			)
				return false;
			baselines.set(receiptKey(input.tenantId, input.lifecycleGeneration), {
				receipt_digest: input.receiptDigest,
				receipt_preimage_json: input.receiptPreimageJson,
				semantics_json: input.semanticsJson,
				semantics_digest: input.semanticsDigest,
				authority_epoch: input.authorityEpoch,
				bootstrap_descriptor_digest: input.receiptBootstrapDigest,
			});
			memory.admissions.set(input.tenantId, {
				...current,
				lastAdmittedLifecycleGeneration: input.lifecycleGeneration,
				lastAdmittedReceiptDigest: input.receiptDigest,
				state: "active",
				lifecycleGeneration: input.lifecycleGeneration,
				inheritingTypes: input.inheritingTypes,
				receiptDigest: input.receiptDigest,
				receiptBootstrapDigest: input.receiptBootstrapDigest,
				policyGeneration: input.identity.activeGeneration,
				tenantRolesRevision: input.identity.tenantRolesRevision,
				activeDigest: input.identity.activeDigest,
				catalogGeneration: input.identity.catalogGeneration,
			});
			return true;
		},
		async resetAdmission(input) {
			trace.push("effect:reset");
			const current = memory.admissions.get(input.tenantId);
			if (!current || current.lifecycleGeneration !== input.expectedLifecycleGeneration)
				return false;
			if (
				input.tuple &&
				(current.policyIssuer.policyStoreId !== input.tuple.identity.policyStoreId ||
					current.policyIssuer.controlProfileId !== input.tuple.identity.controlProfileId)
			)
				return false;
			memory.admissions.set(input.tenantId, {
				...current,
				...(input.authorityEpoch || input.state === "quarantined"
					? { lastAdmittedLifecycleGeneration: null, lastAdmittedReceiptDigest: null }
					: {}),
				state: input.state,
				resumes: input.resumes,
				lifecycleGeneration: input.lifecycleGeneration,
				authorityEpoch: input.authorityEpoch ?? current.authorityEpoch,
				receiptDigest: null,
				receiptBootstrapDigest: null,
				inheritingTypes: [],
				quarantine: input.state === "building" ? null : current.quarantine,
				...(input.tuple
					? {
							configurationGeneration: input.tuple.configurationGeneration,
							policyGeneration: input.tuple.identity.activeGeneration,
							tenantRolesRevision: input.tuple.identity.tenantRolesRevision,
							activeDigest: input.tuple.identity.activeDigest,
							catalogGeneration: input.tuple.identity.catalogGeneration,
						}
					: {}),
			});
			return true;
		},
		async readControlReceipt(tenantId, idempotencyKey) {
			trace.push("J?");
			return receipts.get(receiptKey(tenantId, idempotencyKey));
		},
		async insertControlReceipt(row) {
			trace.push("J");
			const at = receiptKey(row.tenantId, row.idempotencyKey);
			if (receipts.has(at)) throw new Error("duplicate receipt");
			receipts.set(at, row);
		},
		async deleteControlReceipts(tenantId) {
			for (const at of receipts.keys())
				if ((JSON.parse(at) as string[])[0] === tenantId) receipts.delete(at);
		},
		async readVerifierProgress(tenantId) {
			return progress.get(tenantId);
		},
		async writeVerifierProgress(row, expected) {
			trace.push("effect:progress");
			if (state.failProgressWrite) return false;
			const current = progress.get(row.tenantId);
			if (expected === null) {
				if (current !== undefined) return false;
			} else if (
				current === undefined ||
				current === "malformed" ||
				current.hRevision !== expected.hRevision ||
				current.authorityEpoch !== expected.authorityEpoch ||
				current.lifecycleGeneration !== expected.lifecycleGeneration
			)
				return false;
			progress.set(row.tenantId, row);
			return true;
		},
		async deleteVerifierProgress(tenantId) {
			trace.push("effect:deleteProgress");
			progress.delete(tenantId);
		},
		async readHierarchyRevision(tenantId, mode) {
			trace.push(mode === "exclusive" ? "H X" : "H S");
			const value = hRevision.get(tenantId);
			return value === undefined ? undefined : String(value);
		},
		async scanLinks(tenantId, after, limit) {
			const sortKey = (ref: HierarchyRef) => JSON.stringify([ref.type, ref.id]);
			const rows = [...memory.links(tenantId).values()]
				.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1))
				.filter((row) => after === null || sortKey(row) > sortKey(after));
			return rows.slice(0, state.overscan ? limit + 1 : limit) as readonly HierarchyLinkRow[];
		},
	};
	const putLink = (
		tenantId: string,
		ref: HierarchyRef,
		parent: HierarchyRef | null,
		height = 0,
		extra: Partial<HierarchyLinkRow> = {},
	) => {
		putResource(tenantId, ref);
		return memory.links(tenantId).set(key(ref), {
			type: ref.type,
			id: ref.id,
			parent,
			subtreeHeight: height,
			linkRevision: "1",
			...extra,
		});
	};
	return {
		...memory,
		session,
		placement,
		putResource,
		trace,
		hRevision,
		inventory,
		receipts,
		progress,
		state,
		putLink,
	};
}
