/**
 * The inherited read's selected-row contract at the engine (labelled session double; the SQL
 * adapters' exact pair filtering is covered by their owning public-read suites): only the actor's
 * exact subject/group pairs are selected, bounded by the natural (1 + 64) × 17 key bound; every
 * selected row (expired included) is validated; the only semantic cap is the emitted-assignment cap.
 */
import { describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	hierarchyTypeGraph,
	MAX_DESCRIBED_INHERITED_ROWS,
	MAX_INHERITED_CANDIDATE_ROWS,
	isInheritedTargetMissing,
	projectInheritedResource,
	readInheritedResource,
	readInheritedTarget,
	validateInheritedAdmission,
} from "../src/internal/transaction-runtime.js";

const folderGraph = hierarchyTypeGraph({
	folder: { actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
});
const profile = '["app","rolebook_control"]';
const store = '["app","rolebook"]';
const alice = { type: "user", id: "alice" };
const groups = Array.from({ length: 64 }, (_, index) => ({ type: "team", id: `g${index}` }));
// A 17-link chain: d → f15 → … → f0.
const chainRows = [
	{
		type: "document",
		id: "d",
		parent: { type: "folder", id: "f15" },
		subtreeHeight: 0,
		linkRevision: "1",
	},
	...Array.from({ length: 16 }, (_, index) => {
		const level = 15 - index;
		return {
			type: "folder",
			id: `f${level}`,
			parent: level === 0 ? null : { type: "folder", id: `f${level - 1}` },
			subtreeHeight: index + 1,
			linkRevision: "1",
		};
	}),
];
/** TEST DOUBLE bootstrap provider (unit selection test only; owning SQL tests use the real one). */
const DIGEST = `sha256:${"d".repeat(64)}`;
const bootstrapDouble = {
	resourceType: "admin",
	descriptorDigest: DIGEST,
	async readInSnapshot() {
		return {
			resource: trustedResource({ type: "admin", id: "a" }, [], {}),
			version: "v1",
			incarnation: "1",
		};
	},
};
const admission = {
	tenantId: "t",
	state: "active" as const,
	resumes: null,
	lifecycleGeneration: "2",
	authorityEpoch: "e",
	protocolFloor: 1,
	protectedBatchReceiptFloor: 2 as const,
	configurationGeneration: "c",
	policyGeneration: "1",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	inheritingTypes: ["document", "folder"],
	bootstrap: { type: "admin", id: "a", incarnation: "1" },
	bootstrapDescriptorDigest: DIGEST,
	receiptBootstrapDigest: DIGEST,
	membershipRevision: "0",
	receiptDigest: "sha256:r",
	quarantine: null,
	policyIssuer: { policyStoreId: store, controlProfileId: profile },
	activeDigest: "sha256:d",
	catalogGeneration: "1",
};
const provider = {
	status: "resolved" as const,
	async readTenantIdentity() {
		return {
			policyStoreId: store,
			activeGeneration: "1",
			activeDigest: "sha256:d",
			catalogGeneration: "1",
			controlProfileId: profile,
			tenantRolesRevision: "0",
		};
	},
};
const configurations = () => ({
	memberRoles: { viewer: "viewer_role" },
	ownershipRole: "owner_role",
});
const expired = new Date("2000-01-01T00:00:00.000Z");
const row = (scope: string, subject: { type: string; id: string }, expiresAt?: Date) => ({
	scope: { type: scope === "d" ? "document" : "folder", id: scope },
	subject,
	role: "viewer",
	...(expiresAt ? { expiresAt } : {}),
});

/** TEST DOUBLE session: returns `rows` for the selection and records what was requested. */
function run(
	rows: readonly unknown[],
	assignments: readonly unknown[] = [],
	extra: { readonly memberSelection?: "all" } = {},
) {
	const requested: unknown[] = [];
	const session = {
		controlProfileId: profile,
		readAdmission: async () => admission,
		readChain: async () => chainRows,
		async readScopeMemberships(
			_tenant: string,
			_scopes: unknown,
			principals: unknown,
			limit: number,
		) {
			requested.push({ principals, limit });
			return rows as never;
		},
		readOwner: async () => ({ type: "user", id: "owner" }),
		readInstant: async () => "2026-11-13T12:00:00.000Z",
		readSnapshotId: async () => "attempt-1",
		readPrincipalGenerations: async (_tenant: string, principals: readonly unknown[]) =>
			(principals as { type: string; id: string }[]).map((principal) => ({
				...principal,
				generation: "0",
			})),
	};
	const result = readInheritedResource(session, provider, {
		tenantId: "t",
		authorityEpoch: "e",
		target: { type: "document", id: "d" },
		graph: folderGraph,
		configurationGeneration: "c",
		runtime: {
			policyIssuer: store,
			activeGeneration: "1",
			activeDigest: "sha256:d",
			tenantRolesRevision: "0",
		},
		identity: async () => ({
			principal: {
				eligible: true,
				subject: alice,
				tenantScope: { type: "tenant", id: "t" },
				assignments: assignments as never,
				groups,
			},
			expiryDependencies: [],
			revisions: [{ domain: "identityProjection" as const, scope: "s", revision: "1" }],
		}),
		bootstrap: bootstrapDouble,
		...extra,
	});
	return { requested, result };
}

describe("inherited read selection", () => {
	test("selects exactly the actor + group pairs with the natural bound + 1", async () => {
		const { requested, result } = run([]);
		await result;
		expect(requested).toEqual([
			{ principals: [alice, ...groups], limit: MAX_INHERITED_CANDIDATE_ROWS + 1 },
		]);
		expect(MAX_INHERITED_CANDIDATE_ROWS).toBe(65 * 17);
	});

	test("over 256 selected, mostly expired rows still read; the small live binding projects", async () => {
		const rows = [
			...groups.flatMap((group) =>
				["f1", "f2", "f3", "f4", "f5"].map((scope) => row(scope, group, expired)),
			),
			row("f0", alice),
		];
		expect(rows.length).toBe(321);
		const read = await run(rows).result;
		expect(read.snapshot.memberships.length).toBe(321);
		const projected = projectInheritedResource({
			readPoint: read.readPoint,
			snapshot: read.snapshot,
			configurations,
			principals: [alice, ...groups],
			subject: alice,
			identityAssignments: [],
		});
		expect(projected).toMatchObject({ status: "ok" });
		if (projected.status === "ok") expect(projected.assignments).toHaveLength(1);
	});

	test("257 EMITTED assignments (256 identity + 1 live row) refuse; no dedupe first", async () => {
		const identityAssignments = Array.from({ length: 256 }, () => ({
			subject: alice,
			role: "viewer_role",
			scope: { resource: { type: "folder", id: "f0" }, appliesTo: "descendants" as const },
		}));
		const read = await run([row("f0", alice)], identityAssignments).result;
		const projected = projectInheritedResource({
			readPoint: read.readPoint,
			snapshot: read.snapshot,
			configurations,
			principals: [alice],
			subject: alice,
			identityAssignments,
		});
		expect(projected).toMatchObject({ status: "unavailable", reason: "assignment_cap" });
	});

	test.each([
		["an extraneous (unrequested) principal row", [row("f0", { type: "user", id: "mallory" })]],
		["a cross-product pair (requested type, other id)", [row("f0", { type: "team", id: "alice" })]],
		["a row off the chain", [row("f99", alice)]],
		[
			"a malformed expiry on a selected row",
			[row("f3", { type: "team", id: "g0" }, new Date(Number.NaN))],
		],
		[
			"more rows than the natural bound",
			Array.from({ length: MAX_INHERITED_CANDIDATE_ROWS + 1 }, () => row("f0", alice, expired)),
		],
	])("%s is unavailable", async (_label, rows) => {
		await expect(run(rows).result).rejects.toMatchObject({ reason: "corrupt" });
	});
});

/**
 * sharing.inheritance/1 `describeAccess`: the "all" selection reads every subject's chain rows with
 * its own bound, validates each, and still projects only the actor's own principals.
 */
describe("describe selection (every subject on the chain)", () => {
	const mallory = { type: "user", id: "mallory" };

	test("requests every subject with the describe bound + 1, and the decision stays the actor's", async () => {
		const { requested, result } = run([row("f0", alice), row("f3", mallory)], [], {
			memberSelection: "all",
		});
		const read = await result;
		expect(requested).toEqual([{ principals: null, limit: MAX_DESCRIBED_INHERITED_ROWS + 1 }]);
		expect(read.snapshot.memberships).toHaveLength(2);
		const projected = projectInheritedResource({
			readPoint: read.readPoint,
			snapshot: read.snapshot,
			configurations,
			principals: [alice, ...groups],
			subject: alice,
			identityAssignments: [],
		});
		expect(projected).toMatchObject({ status: "ok" });
		if (projected.status === "ok")
			expect(projected.assignments.map((entry) => entry.subject)).toEqual([alice]);
	});

	test("more rows than the describe bound is budget_exhausted, never a shorter description", async () => {
		const rows = Array.from({ length: MAX_DESCRIBED_INHERITED_ROWS + 1 }, (_, index) =>
			row("f0", { type: "user", id: `u${index}` }),
		);
		await expect(run(rows, [], { memberSelection: "all" }).result).rejects.toMatchObject({
			reason: "budget_exhausted",
		});
	});

	test("a row off the chain or with an unusable expiry is still corrupt", async () => {
		await expect(
			run([row("f99", mallory)], [], { memberSelection: "all" }).result,
		).rejects.toMatchObject({ reason: "corrupt" });
		await expect(
			run([row("f2", mallory, new Date(Number.NaN))], [], { memberSelection: "all" }).result,
		).rejects.toMatchObject({ reason: "corrupt" });
	});
});

/**
 * Target classification on the adapter read/writer route, and the strict-page
 * tenant prefix (`validateInheritedAdmission`): both decided at the read point, after the tenant
 * prefix; only both-absent is the ordinary missing answer.
 */
describe("inherited target route and the strict-page admission prefix", () => {
	const identityExpiry = "2026-11-13T12:30:00.000Z";
	const local = {
		principal: {
			eligible: true,
			subject: alice,
			tenantScope: { type: "tenant", id: "t" },
			assignments: [],
		},
		expiryDependencies: [identityExpiry],
		revisions: [{ domain: "identityProjection" as const, scope: "s", revision: "1" }],
	};
	const session = (overrides: Record<string, unknown> = {}) => ({
		controlProfileId: profile,
		readAdmission: async () => admission as never,
		readChain: async () => chainRows,
		readScopeMemberships: async () => [],
		readOwner: async () => ({ type: "user", id: "owner" }),
		readInstant: async () => "2026-11-13T12:00:00.000Z",
		readSnapshotId: async () => "attempt-1",
		readPrincipalGenerations: async () => [],
		...overrides,
	});
	const input = {
		tenantId: "t",
		authorityEpoch: "e",
		target: { type: "document", id: "d" },
		graph: folderGraph,
		configurationGeneration: "c",
		runtime: {
			policyIssuer: store,
			activeGeneration: "1",
			activeDigest: "sha256:d",
			tenantRolesRevision: "0",
		},
		identity: async () => local,
		bootstrap: bootstrapDouble,
	};

	test("present link and row: the read, with the identity expiry bounding validUntil", async () => {
		const read = await readInheritedTarget(session(), provider, input, async () => true);
		expect(isInheritedTargetMissing(read)).toBe(false);
		if (isInheritedTargetMissing(read)) throw new Error("unreachable");
		expect(read.snapshot.chain).toHaveLength(17);
		expect(read.metadata.hierarchy.validUntil).toBe(identityExpiry);
	});

	test("both absent is the ordinary missing answer, identity resolved; a half-present target is corrupt", async () => {
		const absent = await readInheritedTarget(
			session({ readChain: async () => [] }),
			provider,
			input,
			async () => false,
		);
		expect(isInheritedTargetMissing(absent)).toBe(true);
		expect(absent).toEqual({ missing: true, identity: local });
		// Physical row without a link, and a surviving link without its row.
		await expect(
			readInheritedTarget(
				session({ readChain: async () => [] }),
				provider,
				input,
				async () => true,
			),
		).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" });
		await expect(
			readInheritedTarget(session(), provider, input, async () => false),
		).rejects.toMatchObject({
			reason: "corrupt",
		});
	});

	test("the admission prefix: healthy passes; malformed, unenrolled, stale configuration/receipt and a missing bootstrap row refuse", async () => {
		const prefix = (
			sessionOverrides: Record<string, unknown> = {},
			changes: Record<string, unknown> = {},
		) =>
			validateInheritedAdmission(session(sessionOverrides), provider, {
				tenantId: "t",
				authorityEpoch: "e",
				configurationGeneration: "c",
				bootstrap: bootstrapDouble,
				...changes,
			} as never);
		await expect(prefix()).resolves.toBeUndefined();
		await expect(prefix({ readAdmission: async () => "malformed" })).rejects.toMatchObject({
			reason: "corrupt",
		});
		await expect(prefix({ readAdmission: async () => undefined })).rejects.toMatchObject({
			reason: "not_enrolled",
		});
		await expect(prefix({}, { configurationGeneration: "other" })).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		await expect(
			prefix({ readAdmission: async () => ({ ...admission, tenantRolesRevision: "9" }) }),
		).rejects.toMatchObject({ reason: "policy_incompatible" });
		await expect(
			prefix({}, { bootstrap: { ...bootstrapDouble, readInSnapshot: async () => undefined } }),
		).rejects.toMatchObject({ reason: "corrupt" });
	});
});
