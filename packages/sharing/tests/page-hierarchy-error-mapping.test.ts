import { describe, expect, test } from "bun:test";
import { createConsistentPageRunner, type PageBackend } from "../src/consistent-page.js";
import { HierarchyUnavailableError } from "../src/hierarchy-structure.js";
import { inProcessIdentity } from "./page-hooks.js";

/*
 * Strict-page error mapping of hierarchy refusals in the shared runner: TENANT reasons (including
 * `profile_mismatch`, C0-1) are the page's exact answer (`HIERARCHY_UNAVAILABLE`, never a retryable
 * snapshot failure), the explicit
 * `unsupported_isolation` is `capability_missing`, and the other storage-level reasons are left to
 * the backend's own classifier (PostgreSQL and SQLite pin theirs in their packages).
 */

const actor = Object.freeze({ type: "user", id: "alice" });

/** A backend whose page fails at `begin` with `error`, and whose classifier marks what it saw. */
function failing(error: unknown, seen: unknown[]): PageBackend {
	return {
		microsecondInstants: false,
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
		classify(value) {
			seen.push(value);
			return "snapshot_unavailable";
		},
	};
}

async function settle(error: unknown) {
	const seen: unknown[] = [];
	const run = createConsistentPageRunner(failing(error, seen));
	const outcome = await run(
		{ tenantId: "t", subject: actor, identity: inProcessIdentity(() => undefined as never) },
		async () => "page",
	).then(
		() => new Error("expected a refusal"),
		(reason: unknown) => reason,
	);
	return { outcome, classified: seen.length > 0 };
}

describe("strict page runner: hierarchy refusal mapping", () => {
	test.each([
		"enrolled",
		"not_enrolled",
		"building",
		"quarantined",
		"epoch_mismatch",
		"corrupt",
		"budget_exhausted",
		"policy_incompatible",
		"policy_profile_mismatch",
		"identity_unavailable",
		// C0-1: an enrolled raw alias / repair_required codec header is a closed tenant refusal.
		"profile_mismatch",
	] as const)("tenant reason %s passes through unchanged", async (reason) => {
		const error = new HierarchyUnavailableError(reason);
		const { outcome, classified } = await settle(error);
		expect(outcome).toBe(error);
		expect(outcome).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason });
		expect(classified).toBe(false);
	});

	test("unsupported_isolation is capability_missing on every backend", async () => {
		const { outcome, classified } = await settle(
			new HierarchyUnavailableError("unsupported_isolation"),
		);
		expect(outcome).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "capability_missing",
		});
		expect(classified).toBe(false);
	});

	test.each(["barrier_missing", "profile_unbound", "serialization_conflict"] as const)(
		"storage reason %s is classified by the backend",
		async (reason) => {
			const { outcome, classified } = await settle(new HierarchyUnavailableError(reason));
			expect(classified).toBe(true);
			expect(outcome).toMatchObject({ code: "ACCESS_LISTING_UNAVAILABLE" });
		},
	);

	test("profile_mismatch from routeBeforeBracket escapes as the original error; classify and the generic identity are never called", async () => {
		const error = new HierarchyUnavailableError("profile_mismatch");
		const seen: unknown[] = [];
		let identityCalls = 0;
		const run = createConsistentPageRunner({
			...failing(new Error("begin must not run"), seen),
			prepare: () => ({ identityInSnapshot: false }),
			async routeBeforeBracket() {
				throw error;
			},
		});
		const outcome = await run(
			{
				tenantId: "t",
				subject: actor,
				identity: {
					async resolvePrincipal() {
						identityCalls += 1;
						throw new Error("generic identity must not be called");
					},
					async resolvePagePrincipal() {
						identityCalls += 1;
						throw new Error("generic page identity must not be called");
					},
					async matchesInvitationRecipient() {
						return false;
					},
				} as never,
			},
			async () => "page",
		).then(
			() => new Error("expected a refusal"),
			(reason: unknown) => reason,
		);
		expect(outcome).toBe(error);
		expect(outcome).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
		expect(seen).toEqual([]);
		expect(identityCalls).toBe(0);
	});
});
