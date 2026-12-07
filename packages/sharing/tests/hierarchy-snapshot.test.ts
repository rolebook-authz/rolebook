import { describe, expect, test } from "bun:test";
import { captureAuthorizationDecisionMetadata } from "../src/index.js";
import {
	assertHierarchyBatchReceiptResult,
	captureHierarchyBatchDecisionMetadata,
	captureHierarchyDecisionMetadata,
	compareBatchResource,
	decisionMetadataUtf8Bytes,
	establishInheritedReadPoint,
	HIERARCHY_BATCH_METADATA_MAX_BYTES,
	type HierarchyAuthorizationDecisionMetadata,
	type HierarchyAdmissionRow,
	hierarchyDecisionMetadata,
	type InheritedResourceSnapshot,
	projectInheritedPage,
	projectInheritedResource,
	type QualifiedTenantPolicyIdentity,
} from "../src/internal/transaction-runtime.js";

const tenantId = "t1";
const profile = '["app","rolebook_control"]';
const alice = { type: "user", id: "alice" } as const;
const evaluatedAt = "2026-11-13T12:00:00.000Z";
const identity: QualifiedTenantPolicyIdentity = {
	policyStoreId: '["app","rolebook"]',
	activeGeneration: "3",
	activeDigest: "sha256:abc",
	catalogGeneration: "1",
	controlProfileId: profile,
	tenantRolesRevision: "0",
};
const digest = `sha256:${"a".repeat(64)}`;
const bootstrapBinding = { descriptorDigest: digest, resourceType: "tenant_admin" } as const;
const witness = {
	type: "tenant_admin",
	id: "admin",
	incarnation: "1",
	version: "v1",
	descriptorDigest: digest,
} as const;
const admission: HierarchyAdmissionRow = {
	tenantId,
	state: "active",
	resumes: null,
	lifecycleGeneration: "7",
	authorityEpoch: "epoch-1",
	protocolFloor: 1,
	protectedBatchReceiptFloor: 2,
	configurationGeneration: "c1",
	policyGeneration: "3",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	inheritingTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	bootstrapDescriptorDigest: digest,
	receiptBootstrapDigest: digest,
	membershipRevision: "0",
	receiptDigest: "sha256:receipt",
	quarantine: null,
	policyIssuer: { policyStoreId: identity.policyStoreId, controlProfileId: profile },
	activeDigest: identity.activeDigest,
	catalogGeneration: identity.catalogGeneration,
};
const establish = (changes: Partial<Parameters<typeof establishInheritedReadPoint>[0]> = {}) =>
	establishInheritedReadPoint({
		admission,
		controlProfileId: profile,
		authorityEpoch: "epoch-1",
		readIdentity: identity,
		runtimeIdentity: identity,
		evaluatedAt,
		bootstrap: bootstrapBinding,
		...changes,
	});

const configurations = (type: string) =>
	type === "folder"
		? { memberRoles: { viewer: "folder_viewer" }, ownershipRole: "folder_owner" }
		: type === "document"
			? { memberRoles: { viewer: "document_viewer" }, ownershipRole: "document_owner" }
			: undefined;
const doc = { type: "document", id: "d1" };
const f1 = { type: "folder", id: "f1" };
const f0 = { type: "folder", id: "f0" };
const chain = [
	{ ref: doc, linkRevision: "4" },
	{ ref: f1, linkRevision: "2" },
	{ ref: f0, linkRevision: "1" },
];
const at = (iso: string) => new Date(iso);
const snapshot = (
	memberships: InheritedResourceSnapshot["memberships"],
): InheritedResourceSnapshot => ({
	chain,
	owner: undefined,
	memberships,
});
const project = (snap: InheritedResourceSnapshot, readPoint = establish()) =>
	projectInheritedResource({
		readPoint,
		snapshot: snap,
		configurations,
		principals: [alice],
		subject: alice,
		identityAssignments: [],
	});

describe("establishInheritedReadPoint", () => {
	test("an active, receipted admission with equal read and runtime identity", () => {
		const point = establish();
		expect(point.lifecycleGeneration).toBe("7");
		expect([...point.inheritingTypes]).toEqual(["document", "folder"]);
	});
	test.each([
		["no admission", { admission: undefined }, "not_enrolled"],
		["another epoch", { authorityEpoch: "epoch-2" }, "epoch_mismatch"],
		["building", { admission: { ...admission, state: "building" as const } }, "building"],
		["quarantined", { admission: { ...admission, state: "quarantined" as const } }, "quarantined"],
		["no receipt", { admission: { ...admission, receiptDigest: null } }, "corrupt"],
		[
			"a stale runtime (other store, same numbers)",
			{ runtimeIdentity: { ...identity, policyStoreId: '["other","rolebook"]' } },
			"policy_profile_mismatch",
		],
		[
			"a stale runtime (same store, older generation)",
			{ runtimeIdentity: { ...identity, activeGeneration: "2" } },
			"policy_incompatible",
		],
		[
			"an admission bound to another issuer (equal numbers)",
			{
				admission: {
					...admission,
					policyIssuer: { policyStoreId: '["other","rolebook"]', controlProfileId: profile },
				},
			},
			"policy_profile_mismatch",
		],
		[
			"another control profile",
			{ controlProfileId: '["other","rolebook_control"]' },
			"policy_incompatible",
		],
		["a non-canonical instant", { evaluatedAt: "2026-11-13T12:00:00Z" }, "corrupt"],
		// Supplement §1: provider digest == A digest == receipt-bound digest, else profile_mismatch.
		[
			"an unbound (NULL digest) admission",
			{ admission: { ...admission, bootstrapDescriptorDigest: null } },
			"profile_mismatch",
		],
		[
			"a receipt that bound another descriptor",
			{ admission: { ...admission, receiptBootstrapDigest: `sha256:${"b".repeat(64)}` } },
			"profile_mismatch",
		],
		[
			"a provider with another descriptor digest",
			{ bootstrap: { ...bootstrapBinding, descriptorDigest: `sha256:${"c".repeat(64)}` } },
			"profile_mismatch",
		],
		[
			"a provider of another bootstrap type",
			{ bootstrap: { ...bootstrapBinding, resourceType: "other_admin" } },
			"profile_mismatch",
		],
	] as const)("%s is unavailable", (_label, changes, reason) => {
		expect(() => establish(changes as never)).toThrow(reason);
	});
});

describe("projectInheritedResource / projectInheritedPage", () => {
	test("ancestor memberships project as descendants; validUntil is the earliest future expiry", () => {
		const result = project(
			snapshot([
				{ scope: f0, subject: alice, role: "viewer", expiresAt: at("2026-11-14T00:00:00.000Z") },
				{ scope: f1, subject: alice, role: "viewer", expiresAt: at("2026-11-13T13:00:00.000Z") },
				// Expired rows are validated but never apply.
				{ scope: f1, subject: alice, role: "viewer", expiresAt: at("2026-11-13T11:00:00.000Z") },
			]),
		);
		expect(result).toMatchObject({
			status: "ok",
			validUntil: Date.parse("2026-11-13T13:00:00.000Z"),
		});
		if (result.status !== "ok") throw new Error("unreachable");
		expect(
			result.assignments.map((assignment) => [
				assignment.scope.resource.id,
				assignment.scope.appliesTo,
			]),
		).toEqual([
			["f0", "descendants"],
			["f1", "descendants"],
		]);
	});

	test("a non-inheriting target ignores ancestor memberships", () => {
		const point = establish({ admission: { ...admission, inheritingTypes: ["folder"] } });
		const result = project(snapshot([{ scope: f1, subject: alice, role: "viewer" }]), point);
		expect(result).toEqual({ status: "ok", assignments: [], validUntil: null });
	});

	test.each([
		["a repeated link", [chain[0], chain[1], chain[1]]],
		["a non-decimal link revision", [{ ref: doc, linkRevision: "x" }]],
		["an empty chain", []],
	] as const)("%s is unavailable", (_label, links) => {
		expect(project({ chain: links as never, owner: undefined, memberships: [] })).toMatchObject({
			status: "unavailable",
			reason: "incomplete_chain",
		});
	});

	test("a page is complete or unavailable as a whole, with the earliest validUntil", () => {
		const page = (snapshots: readonly InheritedResourceSnapshot[]) =>
			projectInheritedPage({
				readPoint: establish(),
				snapshots,
				configurations,
				principals: [alice],
				subject: alice,
				identityAssignments: [],
			});
		const ok = page([
			snapshot([
				{ scope: f0, subject: alice, role: "viewer", expiresAt: at("2026-11-15T00:00:00.000Z") },
			]),
			snapshot([
				{ scope: f1, subject: alice, role: "viewer", expiresAt: at("2026-11-14T00:00:00.000Z") },
			]),
		]);
		expect(ok).toMatchObject({ status: "ok", validUntil: Date.parse("2026-11-14T00:00:00.000Z") });
		// An unknown label on an unrelated principal's row still makes the whole page unavailable.
		expect(
			page([
				snapshot([]),
				snapshot([{ scope: f1, subject: { type: "user", id: "bob" }, role: "mystery" }]),
			]),
		).toMatchObject({ status: "unavailable", index: 1 });
		expect(
			page([
				snapshot([]),
				snapshot([{ scope: { type: "folder", id: "elsewhere" }, subject: alice, role: "viewer" }]),
			]),
		).toMatchObject({ status: "unavailable", reason: "incomplete_chain", index: 1 });
	});
});

describe("decision metadata schemaVersion 2", () => {
	const base = captureAuthorizationDecisionMetadata({
		schemaVersion: 1,
		scopeId: "scope",
		authorityEpoch: "epoch-1",
		policyVersion: "3",
		revisions: [{ domain: "policy", scope: "global", revision: "3" }],
		evaluatedAt,
		consistency: {
			mode: "consistentLocalSnapshot",
			snapshotId: "s1",
			snapshotObservedAt: evaluatedAt,
		},
	});

	test("records the hierarchy domains; v1 capture still refuses v2", () => {
		const metadata = hierarchyDecisionMetadata({
			base,
			readPoint: establish(),
			chain,
			validUntil: Date.parse("2026-11-14T00:00:00.000Z"),
			bootstrap: witness,
			principalGenerations: [{ type: "user", id: "alice", generation: "2" }],
		});
		expect(metadata.schemaVersion).toBe(2);
		expect(metadata.hierarchy).toEqual({
			controlProfileId: profile,
			lifecycleGeneration: "7",
			receiptDigest: "sha256:receipt",
			policyIdentity: identity,
			links: [
				{ type: "document", id: "d1", linkRevision: "4" },
				{ type: "folder", id: "f1", linkRevision: "2" },
				{ type: "folder", id: "f0", linkRevision: "1" },
			],
			validUntil: "2026-11-14T00:00:00.000Z",
			bootstrap: witness,
			membershipRevision: "0",
			principalGenerations: [{ type: "user", id: "alice", generation: "2" }],
		});
		expect(captureHierarchyDecisionMetadata(metadata)).toEqual(metadata);
		expect(() => captureAuthorizationDecisionMetadata(metadata)).toThrow("v1");
	});

	test("refuses malformed v2 evidence", () => {
		const good = hierarchyDecisionMetadata({
			base,
			readPoint: establish(),
			chain,
			validUntil: null,
			bootstrap: witness,
			principalGenerations: [],
		});
		const broken = (hierarchy: Record<string, unknown>) => ({
			...good,
			hierarchy: { ...good.hierarchy, ...hierarchy },
		});
		for (const value of [
			broken({ validUntil: evaluatedAt }),
			broken({ links: [] }),
			broken({ links: [good.hierarchy.links[0], good.hierarchy.links[0]] }),
			broken({ policyIdentity: { ...identity, controlProfileId: "other" } }),
			broken({ extra: 1 }),
			broken({ membershipRevision: "x" }),
			broken({ bootstrap: { ...witness, version: "" } }),
			broken({
				principalGenerations: [
					{ type: "user", id: "alice", generation: "1" },
					{ type: "user", id: "alice", generation: "1" },
				],
			}),
			{ ...good, schemaVersion: 1 },
		])
			expect(() => captureHierarchyDecisionMetadata(value)).toThrow("v2");
		expect(() =>
			hierarchyDecisionMetadata({
				base: { ...base, authorityEpoch: "epoch-2" },
				readPoint: establish(),
				chain,
				validUntil: null,
				bootstrap: witness,
				principalGenerations: [],
			}),
		).toThrow("epoch_mismatch");
	});
});

describe("decision metadata schemaVersion 3", () => {
	const evaluated = "2026-11-13T12:00:00.000Z";
	const base = captureAuthorizationDecisionMetadata({
		schemaVersion: 1,
		scopeId: "scope",
		authorityEpoch: "epoch-1",
		policyVersion: "3",
		revisions: [
			{ domain: "policy", scope: "global", revision: "3" },
			{ domain: "sharing", scope: "a", revision: "1" },
			{ domain: "sharing", scope: "b", revision: "1" },
		],
		evaluatedAt: evaluated,
		consistency: {
			mode: "consistentLocalSnapshot",
			snapshotId: "s1",
			snapshotObservedAt: evaluated,
		},
	});
	const hierarchy = (
		id: string,
		pad = "p",
	): HierarchyAuthorizationDecisionMetadata["hierarchy"] => ({
		controlProfileId: profile,
		lifecycleGeneration: "7",
		receiptDigest: "sha256:receipt",
		policyIdentity: identity,
		links: [
			{ type: "document", id, linkRevision: "4" },
			{ type: "folder", id: pad, linkRevision: "1" },
		],
		validUntil: "2026-11-14T00:00:00.000Z",
		bootstrap: witness,
		membershipRevision: "0",
		principalGenerations: [{ type: "user", id: "alice", generation: "2" }],
	});
	const batch = (ids: readonly string[], pad = "p") =>
		captureHierarchyBatchDecisionMetadata({
			...base,
			schemaVersion: 3,
			targets: ids.map((id) => ({
				resource: { type: "document", id },
				hierarchy: hierarchy(id, pad),
			})),
		});

	test("keeps UTF-16 id order and aligns the stored result", () => {
		const emoji = "\uD83D\uDE00";
		const tilde = "\uFF5E";
		expect(compareBatchResource({ id: emoji }, { id: tilde })).toBeLessThan(0);
		expect(() => batch([tilde, emoji])).toThrow("v3");
		const metadata = batch([emoji, tilde]);
		expect(metadata.targets.map((target) => target.resource.id)).toEqual([emoji, tilde]);
		expect(metadata.schemaVersion).toBe(3);
		expect("hierarchy" in metadata).toBe(false);
		const result = {
			updates: metadata.targets.map((target) => ({ resource: target.resource, version: "v2" })),
		};
		expect(() => assertHierarchyBatchReceiptResult(result, metadata)).not.toThrow();
		expect(() =>
			assertHierarchyBatchReceiptResult({ updates: [...result.updates].reverse() }, metadata),
		).toThrow("batch receipt");
	});

	test("refuses one target, unsorted revisions, a mismatched first link, and 65 revisions", () => {
		expect(() => batch(["only"])).toThrow("v3");
		expect(() =>
			captureHierarchyBatchDecisionMetadata({
				...base,
				schemaVersion: 3,
				revisions: [...base.revisions].reverse(),
				targets: ["a", "b"].map((id) => ({
					resource: { type: "document", id },
					hierarchy: hierarchy(id),
				})),
			}),
		).toThrow("v3");
		const broken = batch(["a", "b"]);
		const mismatched = {
			...broken,
			targets: broken.targets.map((target, index) =>
				index === 0
					? {
							...target,
							hierarchy: {
								...target.hierarchy,
								links: [{ type: "document", id: "other", linkRevision: "4" }],
							},
						}
					: target,
			),
		};
		expect(() => captureHierarchyBatchDecisionMetadata(mismatched)).toThrow("v3");
		const revisions = [
			{ domain: "policy", scope: "global", revision: "3" },
			...Array.from({ length: 64 }, (_, index) => ({
				domain: "sharing" as const,
				scope: `s${String(index).padStart(2, "0")}`,
				revision: "1",
			})),
		];
		expect(() =>
			captureHierarchyBatchDecisionMetadata({
				...base,
				schemaVersion: 3,
				revisions,
				targets: ["a", "b"].map((id) => ({
					resource: { type: "document", id },
					hierarchy: hierarchy(id),
				})),
			}),
		).toThrow("metadata");
	});

	test("accepts exactly 262144 canonical UTF-8 bytes and refuses 262145", () => {
		const ids = Array.from({ length: 32 }, (_, index) => `d${String(index).padStart(2, "0")}`);
		const pads = Array.from({ length: 32 }, () => Array.from({ length: 16 }, () => 1));
		const fit = (lengths: readonly (readonly number[])[]) =>
			captureHierarchyBatchDecisionMetadata({
				...base,
				revisions: [{ domain: "policy", scope: "global", revision: "3" }],
				schemaVersion: 3,
				targets: ids.map((id, target) => ({
					resource: { type: "document", id },
					hierarchy: {
						...hierarchy(id),
						links: [
							{ type: "document", id, linkRevision: "4" },
							...(lengths[target] ?? []).map((length, index) => ({
								type: "folder",
								id: `${String(index).padStart(2, "0")}${"a".repeat(length)}`,
								linkRevision: "1",
							})),
						],
					},
				})),
			});
		const measured = decisionMetadataUtf8Bytes(fit(pads));
		let deficit = HIERARCHY_BATCH_METADATA_MAX_BYTES - measured;
		expect(deficit).toBeGreaterThan(0);
		for (const row of pads) {
			for (const [index, length] of row.entries()) {
				if (deficit === 0) break;
				const add = Math.min(1000 - length, deficit);
				row[index] = length + add;
				deficit -= add;
			}
		}
		expect(deficit).toBe(0);
		const exact = fit(pads);
		expect(decisionMetadataUtf8Bytes(exact)).toBe(HIERARCHY_BATCH_METADATA_MAX_BYTES);
		const over = pads.map((row) => [...row]);
		over[0] = [...(over[0] ?? [])];
		over[0][0] = (over[0][0] ?? 1) + 1;
		expect(() => fit(over)).toThrow("v3");
		expect(Date.parse(exact.targets[0]?.hierarchy.validUntil ?? "")).toBeLessThan(Date.now());
	});
});
