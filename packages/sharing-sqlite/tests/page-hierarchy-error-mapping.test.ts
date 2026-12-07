import { describe, expect, test } from "bun:test";
import {
	createConsistentPageRunner,
	HierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import { sqlitePageBackend } from "../src/consistent-page.js";

/*
 * SQLite strict-page classification of storage-level hierarchy refusals: no PostgreSQL conflict
 * semantics, so after its bounded busy retry a hierarchy serialization conflict, like the
 * profile_unbound/barrier reasons, is `snapshot_unavailable`. Tenant reasons (including
 * `profile_mismatch`, C0-1) pass through as
 * HIERARCHY_UNAVAILABLE; `unsupported_isolation` is the runner's explicit `capability_missing`.
 */

// Classification reads nothing from the adapter context beyond construction.
const backend = sqlitePageBackend(
	{ options: { lockEligibleSubjects: async () => true }, memberTable: "m" } as never,
	undefined,
);
const classify = (error: unknown) => backend.classify?.(error);

describe("SQLite strict page: hierarchy and driver error classification", () => {
	test.each(["serialization_conflict", "barrier_missing", "profile_unbound"] as const)(
		"storage reason %s -> snapshot_unavailable",
		(reason) => {
			expect(classify(new HierarchyUnavailableError(reason))).toBe("snapshot_unavailable");
		},
	);

	test("raw driver errors keep their classification", () => {
		expect(classify(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))).toBe(
			"snapshot_unavailable",
		);
		expect(classify(new Error("worker exited"))).toBe("snapshot_unavailable");
	});

	test("through the runner: storage, isolation and tenant reasons", async () => {
		const settle = async (error: unknown) => {
			const run = createConsistentPageRunner({
				...backend,
				prepare: () => ({ identityInSnapshot: true }),
				open: () => ({
					async begin() {
						throw error;
					},
					listCandidates: async () => ({ candidates: [], exhausted: true }),
					hydrate: async () => [],
					seal: async () => "sealed" as const,
					commit: async () => undefined,
					abort: () => undefined,
					settled: Promise.resolve(),
				}),
			});
			return run(
				{
					tenantId: "t",
					subject: { type: "user", id: "alice" },
					identity: { resolvePrincipal: async () => undefined as never } as never,
				},
				async () => "page",
			).then(
				() => new Error("expected a refusal"),
				(reason: unknown) => reason,
			);
		};
		expect(await settle(new HierarchyUnavailableError("unsupported_isolation"))).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "capability_missing",
		});
		for (const reason of ["serialization_conflict", "barrier_missing", "profile_unbound"] as const)
			expect(await settle(new HierarchyUnavailableError(reason))).toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "snapshot_unavailable",
			});
		for (const reason of [
			"enrolled",
			"quarantined",
			"identity_unavailable",
			"policy_profile_mismatch",
			// C0-1: a closed tenant refusal (enrolled raw alias, repair_required codec header).
			"profile_mismatch",
		] as const)
			expect(await settle(new HierarchyUnavailableError(reason))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason,
			});
		expect(await settle(new Error("worker exited"))).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "snapshot_unavailable",
		});
	});
});
