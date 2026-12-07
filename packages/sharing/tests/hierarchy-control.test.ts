import { describe, expect, test } from "bun:test";
import {
	establishControlPoint,
	establishRotationPoint,
	type HierarchyControlPointInput,
} from "../src/hierarchy-control.js";
import type { HierarchyAdmissionRow } from "../src/internal/transaction-runtime.js";

const profile = '["app","rolebook_control"]';
const identity = {
	policyStoreId: '["app","rolebook"]',
	activeGeneration: "3",
	activeDigest: "sha256:abc",
	catalogGeneration: "1",
	controlProfileId: profile,
	tenantRolesRevision: "0",
};
const digest = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;
const base: HierarchyAdmissionRow = {
	tenantId: "t1",
	state: "building",
	resumes: null,
	lifecycleGeneration: "2",
	authorityEpoch: "epoch-1",
	protocolFloor: 1,
	protectedBatchReceiptFloor: 2,
	configurationGeneration: "c1",
	policyGeneration: "3",
	tenantRolesRevision: "0",
	enrolledTypes: ["folder"],
	inheritingTypes: [],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	bootstrapDescriptorDigest: digest,
	receiptBootstrapDigest: null,
	membershipRevision: "0",
	receiptDigest: null,
	quarantine: null,
	policyIssuer: { policyStoreId: identity.policyStoreId, controlProfileId: profile },
	activeDigest: identity.activeDigest,
	catalogGeneration: identity.catalogGeneration,
};
const active: HierarchyAdmissionRow = {
	...base,
	state: "active",
	receiptDigest: "sha256:receipt",
	receiptBootstrapDigest: digest,
	inheritingTypes: ["folder"],
};
const input = (changes: Partial<HierarchyControlPointInput> = {}): HierarchyControlPointInput => ({
	admission: base,
	enrollmentMark: "2",
	operation: "activate",
	authorityEpoch: "epoch-1",
	configurationGeneration: "c1",
	bootstrap: { descriptorDigest: digest, resourceType: "tenant_admin" },
	readIdentity: identity,
	runtimeIdentity: identity,
	...changes,
});
const quarantined = (resumes: "building" | "active", from: HierarchyAdmissionRow) =>
	({
		...from,
		state: "quarantined" as const,
		resumes,
		quarantine: { ref: { type: "folder", id: "f1" }, reason: "missing_parent" as const },
	}) satisfies HierarchyAdmissionRow;

describe("establishControlPoint (packet v4 §1 matrix)", () => {
	test("absent A: enroll proceeds; a sticky mark is corrupt for every operation", () => {
		expect(establishControlPoint(input({ admission: undefined, enrollmentMark: null }))).toEqual({
			kind: "absent",
		});
		expect(() => establishControlPoint(input({ admission: undefined }))).toThrow("corrupt");
		expect(() => establishControlPoint(input({ admission: "malformed" }))).toThrow("corrupt");
	});

	test("building / quarantined-resumes-building: provider = A digest, both receipt fields NULL", () => {
		expect(establishControlPoint(input())).toMatchObject({ kind: "admitted", receipted: false });
		expect(
			establishControlPoint(input({ admission: quarantined("building", base) })),
		).toMatchObject({ receipted: false });
		for (const admission of [
			{ ...base, bootstrapDescriptorDigest: null },
			{ ...base, bootstrapDescriptorDigest: other },
		])
			expect(() => establishControlPoint(input({ admission }))).toThrow("profile_mismatch");
		for (const admission of [
			{ ...base, receiptDigest: "sha256:r" },
			{ ...base, receiptBootstrapDigest: digest },
		])
			expect(() => establishControlPoint(input({ admission }))).toThrow("corrupt");
	});

	test("active / quarantined-resumes-active: provider = A digest = receipt bootstrap digest", () => {
		expect(establishControlPoint(input({ admission: active }))).toMatchObject({ receipted: true });
		expect(
			establishControlPoint(input({ admission: quarantined("active", active) })),
		).toMatchObject({ receipted: true });
		expect(() =>
			establishControlPoint(input({ admission: { ...active, receiptBootstrapDigest: other } })),
		).toThrow("profile_mismatch");
		expect(() =>
			establishControlPoint(input({ admission: { ...active, receiptDigest: null } })),
		).toThrow("corrupt");
	});

	test("epoch, floor, issuer and runtime identity are exact for every operation", () => {
		expect(() => establishControlPoint(input({ authorityEpoch: "epoch-2" }))).toThrow(
			"epoch_mismatch",
		);
		expect(() =>
			establishControlPoint(input({ admission: { ...base, protocolFloor: 2 } })),
		).toThrow("protocol_floor");
		expect(
			establishControlPoint(input({ admission: { ...base, protocolFloor: 2 }, graphHeld: true })),
		).toMatchObject({ kind: "admitted" });
		expect(() =>
			establishControlPoint(input({ admission: { ...base, protocolFloor: 3 }, graphHeld: true })),
		).toThrow("protocol_floor");
		expect(() =>
			establishControlPoint(
				input({ readIdentity: { ...identity, policyStoreId: '["x","rolebook"]' } }),
			),
		).toThrow("policy_profile_mismatch");
		expect(() =>
			establishControlPoint(input({ runtimeIdentity: { ...identity, activeGeneration: "2" } })),
		).toThrow("policy_incompatible");
	});

	test("a legitimate G/T change keeps lifecycle control available; structure needs the current tuple", () => {
		const changed = { ...identity, activeGeneration: "4", activeDigest: "sha256:new" };
		// Readmit/activation/repair/release proceed on the current policy (no stale-admission brick).
		expect(
			establishControlPoint(
				input({ admission: active, readIdentity: changed, runtimeIdentity: changed }),
			),
		).toMatchObject({ kind: "admitted" });
		// Structure is never served on a stale active admission.
		expect(() =>
			establishControlPoint(
				input({
					admission: active,
					operation: "structure",
					readIdentity: changed,
					runtimeIdentity: changed,
				}),
			),
		).toThrow("policy_incompatible");
		expect(() => establishControlPoint(input({ operation: "structure" }))).toThrow("building");
		expect(
			establishControlPoint(input({ admission: active, operation: "structure" })),
		).toMatchObject({
			kind: "admitted",
		});
	});

	test("trusted rotation validator: inverted epoch rule, same profile/bootstrap checks", () => {
		const point = { ...input(), operation: undefined } as never;
		expect(establishRotationPoint(point)).toEqual({ kind: "noop" });
		expect(
			establishRotationPoint({ ...input(), authorityEpoch: "epoch-2" } as never),
		).toMatchObject({ kind: "rotate" });
		expect(() =>
			establishRotationPoint({
				...input(),
				authorityEpoch: "epoch-2",
				admission: { ...base, bootstrapDescriptorDigest: other },
			} as never),
		).toThrow("profile_mismatch");
		expect(() =>
			establishRotationPoint({ ...input(), admission: undefined, enrollmentMark: null } as never),
		).toThrow("not_enrolled");
	});
});
