/**
 * Final enrolled-batch admission fence: the receipt floor, authority epoch, policy profile, and
 * bootstrap authority captured before the first target effect must still match. Fields this fence
 * does not read may change. Each mismatch is a `HierarchyUnavailableError` in check order.
 */
import { describe, expect, test } from "bun:test";
import {
	assertSameProtectedAdmissionBundle,
	type HierarchyAdmissionRow,
} from "../src/hierarchy-engine.js";
import {
	HierarchyUnavailableError,
	type HierarchyUnavailableReason,
} from "../src/hierarchy-structure.js";

const profile = '["app","rolebook_control"]';
const digest = `sha256:${"a".repeat(64)}`;
const issuer = {
	policyStoreId: '["app","rolebook"]',
	controlProfileId: profile,
};
const bootstrap = { type: "tenant_admin", id: "admin", incarnation: "1" };
const captured: HierarchyAdmissionRow = {
	tenantId: "t1",
	state: "active",
	resumes: null,
	lifecycleGeneration: "7",
	authorityEpoch: "epoch-1",
	protocolFloor: 1,
	protectedBatchReceiptFloor: 2,
	configurationGeneration: "c1",
	policyGeneration: "3",
	tenantRolesRevision: "0",
	enrolledTypes: ["document"],
	inheritingTypes: ["document"],
	bootstrap,
	bootstrapDescriptorDigest: digest,
	receiptBootstrapDigest: digest,
	membershipRevision: "4",
	receiptDigest: "sha256:receipt",
	quarantine: null,
	policyIssuer: issuer,
	activeDigest: "sha256:abc",
	catalogGeneration: "1",
};

function admission(overrides: Partial<HierarchyAdmissionRow> = {}): HierarchyAdmissionRow {
	return { ...captured, ...overrides };
}

function refuse(current: HierarchyAdmissionRow, reason: HierarchyUnavailableReason): void {
	const compare = () => assertSameProtectedAdmissionBundle(captured, current);
	expect(compare).toThrow(HierarchyUnavailableError);
	expect(compare).toThrow(expect.objectContaining({ code: "HIERARCHY_UNAVAILABLE", reason }));
}

describe("assertSameProtectedAdmissionBundle", () => {
	test("equal floor, epoch, profile, and bootstrap pass, including fields outside the fence", () => {
		expect(
			assertSameProtectedAdmissionBundle(
				captured,
				admission({
					policyIssuer: { ...issuer },
					bootstrap: { ...bootstrap },
				}),
			),
		).toBeUndefined();
		const floor3 = admission({
			protectedBatchReceiptFloor: 3,
			bootstrapDescriptorDigest: null,
		});
		expect(
			assertSameProtectedAdmissionBundle(floor3, {
				...floor3,
				policyIssuer: { ...floor3.policyIssuer },
				bootstrap: { ...floor3.bootstrap },
			}),
		).toBeUndefined();
		expect(
			assertSameProtectedAdmissionBundle(
				captured,
				admission({
					tenantId: "t2",
					state: "quarantined",
					resumes: "active",
					lifecycleGeneration: "8",
					protocolFloor: 4,
					enrolledTypes: ["folder"],
					inheritingTypes: [],
					receiptBootstrapDigest: null,
					membershipRevision: "9",
					receiptDigest: null,
					quarantine: { ref: { type: "document", id: "d1" }, reason: "missing_parent" },
				}),
			),
		).toBeUndefined();
	});

	test("a different protected batch receipt floor is protocol_floor, ahead of later drift", () => {
		refuse(admission({ protectedBatchReceiptFloor: 3 }), "protocol_floor");
		const floor3 = admission({ protectedBatchReceiptFloor: 3 });
		expect(() => assertSameProtectedAdmissionBundle(floor3, captured)).toThrow(
			expect.objectContaining({
				name: "HierarchyUnavailableError",
				code: "HIERARCHY_UNAVAILABLE",
				reason: "protocol_floor",
			}),
		);
		refuse(
			admission({
				protectedBatchReceiptFloor: 3,
				authorityEpoch: "epoch-2",
				policyGeneration: "9",
				bootstrapDescriptorDigest: null,
			}),
			"protocol_floor",
		);
	});

	test("a changed authority epoch is epoch_mismatch, ahead of profile and bootstrap drift", () => {
		refuse(admission({ authorityEpoch: "epoch-2" }), "epoch_mismatch");
		refuse(
			admission({
				authorityEpoch: "epoch-2",
				policyGeneration: "9",
				bootstrap: { ...bootstrap, incarnation: "2" },
			}),
			"epoch_mismatch",
		);
	});

	test("a changed policy profile is policy_incompatible, ahead of bootstrap drift", () => {
		refuse(
			admission({
				policyIssuer: { policyStoreId: '["other","rolebook"]', controlProfileId: profile },
			}),
			"policy_incompatible",
		);
		refuse(
			admission({
				policyIssuer: { policyStoreId: issuer.policyStoreId, controlProfileId: '["app","other"]' },
			}),
			"policy_incompatible",
		);
		for (const field of [
			"configurationGeneration",
			"policyGeneration",
			"tenantRolesRevision",
			"activeDigest",
			"catalogGeneration",
		] as const)
			refuse(admission({ [field]: `${captured[field]}-next` }), "policy_incompatible");
		refuse(
			admission({ catalogGeneration: "2", bootstrapDescriptorDigest: null }),
			"policy_incompatible",
		);
	});

	test("a changed bootstrap authority or descriptor is profile_mismatch", () => {
		refuse(admission({ bootstrap: { ...bootstrap, type: "workspace" } }), "profile_mismatch");
		refuse(admission({ bootstrap: { ...bootstrap, id: "other" } }), "profile_mismatch");
		refuse(admission({ bootstrap: { ...bootstrap, incarnation: "2" } }), "profile_mismatch");
		refuse(
			admission({ bootstrapDescriptorDigest: `sha256:${"b".repeat(64)}` }),
			"profile_mismatch",
		);
		refuse(admission({ bootstrapDescriptorDigest: null }), "profile_mismatch");
	});
});
