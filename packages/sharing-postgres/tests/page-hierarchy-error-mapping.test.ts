import { describe, expect, test } from "bun:test";
import {
	createConsistentPageRunner,
	HierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import { postgresPageBackend } from "../src/consistent-page.js";
import { createPgExecutor, type PgPoolConnection } from "../src/pg-executor.js";

/*
 * PostgreSQL strict-page classification of storage-level hierarchy refusals: a hierarchy
 * serialization conflict is the same retryable `changed` as SQLSTATE 40001/40P01, and the
 * profile_unbound/barrier reasons are `snapshot_unavailable`. Tenant reasons (including
 * `profile_mismatch`, C0-1) never reach the classifier
 * (they pass through as HIERARCHY_UNAVAILABLE); `unsupported_isolation` is the runner's explicit
 * `capability_missing`. Raw driver errors keep their classification.
 */

// Classification reads nothing from the adapter context beyond construction.
const backend = postgresPageBackend(
	{
		options: { lockEligibleSubjects: async () => true },
		memberTable: "m",
		tenantSqlType: "text",
		resourceSqlType: "text",
	} as never,
	undefined,
);
const classify = (error: unknown) => backend.classify?.(error);
const sqlError = (code: string) => Object.assign(new Error(`sqlstate ${code}`), { code });

describe("PostgreSQL strict page: hierarchy and driver error classification", () => {
	test.each([
		["serialization_conflict", "changed"],
		["barrier_missing", "snapshot_unavailable"],
		["profile_unbound", "snapshot_unavailable"],
	] as const)("storage reason %s -> %s", (reason, expected) => {
		expect(classify(new HierarchyUnavailableError(reason))).toBe(expected);
	});

	test("raw driver errors keep their classification", () => {
		expect(classify(sqlError("40001"))).toBe("changed");
		expect(classify(sqlError("40P01"))).toBe("changed");
		expect(classify(sqlError("57014"))).toBe("session_expired");
		expect(classify(new Error("connect ECONNREFUSED"))).toBe("snapshot_unavailable");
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
		expect(await settle(new HierarchyUnavailableError("serialization_conflict"))).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "changed",
		});
		expect(await settle(new HierarchyUnavailableError("unsupported_isolation"))).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "capability_missing",
		});
		for (const reason of ["barrier_missing", "profile_unbound"] as const)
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
		expect(await settle(new Error("connect ECONNREFUSED"))).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "snapshot_unavailable",
		});
	});

	test("routeBeforeBracket aborts its read-page lease when the deadline signal aborts", async () => {
		let markConnectEntered!: () => void;
		const connectEntered = new Promise<void>((resolve) => {
			markConnectEntered = resolve;
		});
		let releaseConnect!: () => void;
		const connectGate = new Promise<void>((resolve) => {
			releaseConnect = resolve;
		});
		const queries: string[] = [];
		const released: (Error | boolean | undefined)[] = [];
		const client: PgPoolConnection = {
			query: async (sql) => {
				queries.push(sql);
				return { rows: [], rowCount: 0 };
			},
			release(error) {
				released.push(error);
			},
		};
		const sql = createPgExecutor({
			async connect() {
				markConnectEntered();
				await connectGate;
				return client;
			},
		});
		const leaseBackend = postgresPageBackend(
			{
				sql,
				options: { lockEligibleSubjects: async () => true },
				memberTable: "m",
				tenantSqlType: "text",
				resourceSqlType: "text",
			} as never,
			undefined,
		);
		const controller = new AbortController();
		const attempt = leaseBackend.routeBeforeBracket?.(
			{
				tenantId: "t",
				subject: { type: "user", id: "alice" },
				identity: { resolvePrincipal: async () => undefined as never } as never,
			},
			{ signal: controller.signal, remainingMs: () => 500 },
		);
		if (!attempt || !("settled" in attempt)) throw new Error("expected routeBeforeBracket handle");
		let settled = false;
		void attempt.settled.then(() => {
			settled = true;
		});
		await connectEntered;
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(settled).toBe(false);
		releaseConnect();
		await expect(attempt.result).rejects.toThrow("The read page has ended");
		await attempt.settled;
		expect(settled).toBe(true);
		expect(queries).toEqual([]);
		expect(released).toEqual([true]);
	});
});
