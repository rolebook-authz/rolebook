import { describe, expect, test } from "bun:test";
import {
	decodePolicyCatalogDescriptor,
	encodePolicyCatalogDescriptor,
	MAX_POLICY_CATALOG_ENTRIES,
	type PolicyCatalogDescriptor,
	POLICY_CATALOG_POSITION_LIMITS,
	planPolicyCatalogRegistration,
	requireIssuer,
	requireProfileCatalogMatch,
	requireTenantPolicyIdentity,
	validatePolicyCatalog,
} from "../src/internal/transaction-runtime.js";

const profile = '["app","rolebook_control"]';
const descriptor = (prefix: string, overrides: Partial<PolicyCatalogDescriptor> = {}) => ({
	sharingTablePrefix: prefix,
	resourceType: "document",
	descriptorBinding: `document|app.${prefix}|workspace_id|id|text|text|version|rolebook_sharing_revision`,
	resourceSchema: "app",
	sharingSchema: "app",
	controlProfileId: profile,
	...overrides,
});
const rows = (list: readonly PolicyCatalogDescriptor[]) =>
	list.map((entry, index) => ({
		entryIndex: index + 1,
		descriptor: encodePolicyCatalogDescriptor(entry),
	}));
const mismatch = { code: "HIERARCHY_UNAVAILABLE", reason: "policy_profile_mismatch" };

describe("catalog descriptor codec (v3 §3)", () => {
	test("exact canonical six-position array round-trips; noncanonical text refuses", () => {
		const value = descriptor("docs");
		const text = encodePolicyCatalogDescriptor(value);
		expect(JSON.parse(text)).toEqual([
			"docs",
			"document",
			value.descriptorBinding,
			"app",
			"app",
			profile,
		]);
		expect(decodePolicyCatalogDescriptor(text)).toEqual(value);
		expect(decodePolicyCatalogDescriptor(text.replace(",", ", "))).toBeUndefined();
		expect(
			decodePolicyCatalogDescriptor(JSON.stringify(JSON.parse(text).slice(0, 5))),
		).toBeUndefined();
		expect(
			decodePolicyCatalogDescriptor(
				encodePolicyCatalogDescriptor({ ...value, controlProfileId: "not-a-pair" }),
			),
		).toBeUndefined();
	});

	test("the maximal legal PostgreSQL descriptor binding (522 chars) is representable; one more is not", () => {
		const id63 = (letter: string) => letter.repeat(63);
		const binding = [
			`r${"t".repeat(127)}`,
			`${id63("s")}.${id63("t")}`,
			id63("a"),
			id63("b"),
			"uuid",
			"uuid",
			id63("c"),
			id63("d"),
		].join("|");
		expect(binding.length).toBe(522);
		expect(POLICY_CATALOG_POSITION_LIMITS.descriptorBinding).toBe(522);
		const maximal = descriptor(id63("p"), {
			resourceType: `r${"t".repeat(127)}`,
			descriptorBinding: binding,
			resourceSchema: id63("s"),
			sharingSchema: id63("u"),
			controlProfileId: JSON.stringify([id63("v"), id63("w")]),
		});
		expect(decodePolicyCatalogDescriptor(encodePolicyCatalogDescriptor(maximal))).toEqual(maximal);
		expect(
			decodePolicyCatalogDescriptor(
				encodePolicyCatalogDescriptor({ ...maximal, descriptorBinding: `${binding}x` }),
			),
		).toBeUndefined();
	});
});

describe("full catalog validation and registration plan", () => {
	test("contiguous ordinals, injective key, cap 256; 257 refused before writing", () => {
		const full = Array.from({ length: MAX_POLICY_CATALOG_ENTRIES }, (_, index) =>
			descriptor(`p${index}`),
		);
		const catalog = validatePolicyCatalog(rows(full));
		expect(catalog.entries.length).toBe(256);
		expect(() => planPolicyCatalogRegistration(catalog, [descriptor("p256")])).toThrow(
			expect.objectContaining(mismatch),
		);
		// Identical re-registration is not a new entry, even at the cap.
		expect(planPolicyCatalogRegistration(catalog, [descriptor("p0")])).toEqual([]);
		expect(() => validatePolicyCatalog(rows([...full, descriptor("x")]))).toThrow(
			expect.objectContaining(mismatch),
		);
		expect(() =>
			validatePolicyCatalog([
				{ entryIndex: 2, descriptor: encodePolicyCatalogDescriptor(descriptor("a")) },
			]),
		).toThrow(expect.objectContaining(mismatch));
		expect(() => validatePolicyCatalog(rows([descriptor("a"), descriptor("a")]))).toThrow(
			expect.objectContaining(mismatch),
		);
	});

	test("a conflicting descriptor under an existing key refuses; distinct schemas are distinct keys", () => {
		const catalog = validatePolicyCatalog(rows([descriptor("a")]));
		expect(() =>
			planPolicyCatalogRegistration(catalog, [descriptor("a", { resourceType: "folder" })]),
		).toThrow(expect.objectContaining(mismatch));
		expect(
			planPolicyCatalogRegistration(catalog, [descriptor("a", { sharingSchema: "other" })]),
		).toHaveLength(1);
		// SQLite: sharing prefixes are globally unique.
		expect(() =>
			planPolicyCatalogRegistration(catalog, [descriptor("a", { sharingSchema: "other" })], {
				globalPrefix: true,
			}),
		).toThrow(expect.objectContaining(mismatch));
	});

	test("a profile's registry must equal its catalog entries exactly", () => {
		const catalog = validatePolicyCatalog(rows([descriptor("a"), descriptor("b")]));
		requireProfileCatalogMatch(catalog, profile, [descriptor("a"), descriptor("b")]);
		for (const registry of [
			[descriptor("a")],
			[descriptor("a"), descriptor("b"), descriptor("c")],
			[descriptor("a"), descriptor("b", { resourceSchema: "elsewhere" })],
			[descriptor("a"), descriptor("a")],
		])
			expect(() => requireProfileCatalogMatch(catalog, profile, registry)).toThrow(
				expect.objectContaining(mismatch),
			);
		expect(() => requireProfileCatalogMatch(catalog, '["app","other"]', [])).toThrow(
			expect.objectContaining(mismatch),
		);
	});
});

describe("tenant tuple and issuer", () => {
	const tuple = {
		policyStoreId: '["app","rolebook"]',
		activeGeneration: "2",
		activeDigest: "none",
		catalogGeneration: "1",
		controlProfileId: profile,
		tenantRolesRevision: "0",
	};
	test("malformed tuples and another issuer are policy_profile_mismatch", () => {
		expect(requireTenantPolicyIdentity(tuple, profile)).toEqual(tuple);
		for (const value of [
			null,
			{ ...tuple, activeGeneration: "02" },
			{ ...tuple, policyStoreId: "rolebook" },
			{ ...tuple, controlProfileId: '["x","y"]' },
		])
			expect(() => requireTenantPolicyIdentity(value, profile)).toThrow(
				expect.objectContaining(mismatch),
			);
		expect(() =>
			requireIssuer(tuple, { policyStoreId: '["other","rolebook"]', controlProfileId: profile }),
		).toThrow(expect.objectContaining(mismatch));
	});
});
