import { beforeAll, describe, expect, test } from "bun:test";
import {
	auditDocumentWorkload,
	auditDocumentLifecycleWorkload,
	documentWorkload,
} from "@rolebook/sharing-testkit";
import { Pool } from "pg";
import { postgresTestUrl } from "./postgres-gate.js";

// Dynamic import keeps an explicitly skipped real-server suite from claiming
// (or instrumenting) execution of the database profile when no fixture exists.
const suite = postgresTestUrl ? describe : describe.skip;
suite("ROLEBOOK-66 real PostgreSQL document parity", () => {
	let workload: typeof import("../conformance/document-workload.js");
	beforeAll(async () => {
		workload = await import("../conformance/document-workload.js");
	});
	const connectionString = postgresTestUrl ?? "";

	test("canonical oracle admits persisted PostgreSQL evidence and rejects injected allowance", async () => {
		const pool = new Pool({ connectionString });
		try {
			const before = (
				await pool.query(
					"SELECT nspname FROM pg_namespace WHERE nspname LIKE 'rb_conformance_%' ORDER BY nspname",
				)
			).rows;
			const result = await workload.runDocumentWorkload(connectionString);
			expect(result.evidence.observations).toHaveLength(documentWorkload.cases.length);
			expect(auditDocumentWorkload(result.evidence)).toEqual([]);
			expect(auditDocumentLifecycleWorkload(result.lifecycle)).toEqual([]);
			expect(result.database.rolsuper).toBe(false);
			expect(result.database.public_usage).toBe(false);
			expect(result.database.temporary).toBe(false);
			expect(
				(
					await pool.query(
						"SELECT nspname FROM pg_namespace WHERE nspname LIKE 'rb_conformance_%' ORDER BY nspname",
					)
				).rows,
			).toEqual(before);
			expect(
				auditDocumentWorkload({
					...result.evidence,
					observations: result.evidence.observations.map((o) =>
						o.id === "PW-NO-GRANT" ? { ...o, status: "committed", receipt: true } : o,
					),
				}),
			).toContain("FALSE_ALLOW:PW-NO-GRANT");
		} finally {
			await pool.end();
		}
	}, 30000);

	test("CLI reports actual fixture metadata and deterministic corpus hashes", async () => {
		const result = await workload.runDocumentWorkloadCommand([], { connectionString });
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		const report = JSON.parse(result.stdout);
		expect(report.admitted).toBe(true);
		expect(report.violations).toEqual([]);
		expect(report.profile.id).toBe("sharing-postgres-v2");
		expect(report.profile.harnessUnmodeled).toContain("same-tenant-moves");
		expect(report.oracle.id).toBe(documentWorkload.id);
		expect(report.runtime.database.version).toContain("PostgreSQL 18");
		expect(report.runtime.driver).toBeString();
		expect(report.oracleSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(report.profileSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(report.lockSha256).toMatch(/^[a-f0-9]{64}$/);
		expect(
			report.implementationHashes["packages/sharing-postgres/src/protected-authority.ts"],
		).toMatch(/^[a-f0-9]{64}$/);
		expect(report.implementationHashes["packages/sharing-postgres/src/pg-executor.ts"]).toMatch(
			/^[a-f0-9]{64}$/,
		);
		expect(report.implementationHashes["dist/index.js"]).toMatch(/^[a-f0-9]{64}$/);
		expect(report.implementationHashes["packages/sharing/dist/index.js"]).toMatch(/^[a-f0-9]{64}$/);
		expect(Object.keys(report.sourceHashes)).toHaveLength(6);
		for (const value of Object.values(report.sourceHashes)) expect(value).toMatch(/^[a-f0-9]{64}$/);
		expect(result.stdout).not.toContain(connectionString);
	}, 30000);

	test("CLI negative control fails with FALSE_ALLOW", async () => {
		const result = await workload.runDocumentWorkloadCommand(["--inject-false-allow"], {
			connectionString,
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe("");
		const report = JSON.parse(result.stdout);
		expect(report.admitted).toBe(false);
		expect(report.violations).toContain("FALSE_ALLOW:PW-NO-GRANT");
	}, 30000);

	test.each(["--inject-delete-effect", "--inject-stale-token", "--inject-stale-effect"])(
		"v2 PostgreSQL command rejects %s",
		async (flag) => {
			const result = await workload.runDocumentWorkloadCommand([flag], { connectionString });
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toBe("");
			expect(JSON.parse(result.stdout).violations).toContain(
				flag === "--inject-delete-effect"
					? "DELETE_EFFECT:MD-ALLOW"
					: flag === "--inject-stale-token"
						? "STALE_TOKEN_ACCEPTED"
						: "STALE_TOKEN_EFFECT",
			);
		},
		30000,
	);

	test("profile rejects remote or invalid connections before fixture creation", () => {
		for (const url of [
			"postgresql://localhost/rolebook",
			"postgres://127.0.0.1:5432/rolebook",
			"postgresql://[::1]/rolebook",
		])
			expect(() => workload.assertLocalConnection(url)).not.toThrow();
		for (const url of [
			"invalid",
			"postgresql://example.com/rolebook",
			"https://localhost/rolebook",
			"postgresql://localhost/rolebook?host=example.com",
			"postgresql://localhost/rolebook?host=/tmp",
			"postgresql://localhost/rolebook?port=5433",
			"postgresql://localhost/rolebook?database=other",
			"postgresql://localhost/rolebook#override",
		])
			expect(() => workload.assertLocalConnection(url)).toThrow("local PostgreSQL");
	});

	test("fixture privilege admission fails closed on each prerequisite", () => {
		const valid = {
			rolsuper: false,
			rolcreatedb: false,
			rolcreaterole: false,
			rolbypassrls: false,
			rolinherit: false,
			public_usage: false,
			public_create: false,
			temporary: false,
			other_databases: false,
			memberships: false,
			can_connect: true,
			can_create: true,
			server_version_num: "180004",
		};
		expect(() => workload.assertRestrictedFixture(valid)).not.toThrow();
		expect(() => workload.assertRestrictedFixture(undefined)).toThrow("prerequisites");
		for (const [key, value] of Object.entries(valid)) {
			expect(() =>
				workload.assertRestrictedFixture({
					...valid,
					[key]: typeof value === "boolean" ? !value : "170000",
				}),
			).toThrow("prerequisites");
		}
		for (const version of ["NaN", "190000", undefined])
			expect(() =>
				workload.assertRestrictedFixture({ ...valid, server_version_num: version }),
			).toThrow("prerequisites");
	});

	test("CLI rejects absent fixture, arguments, and toolchain without running SQL", async () => {
		let calls = 0;
		const run = async () => {
			calls++;
			throw new Error("must not run");
		};
		for (const result of [
			await workload.runDocumentWorkloadCommand([], { connectionString: "", run }),
			await workload.runDocumentWorkloadCommand(["--typo"], { connectionString, run }),
			await workload.runDocumentWorkloadCommand(
				["--inject-delete-effect", "--inject-stale-effect"],
				{ connectionString, run },
			),
			await workload.runDocumentWorkloadCommand([], { connectionString, run, bunVersion: "1.4.4" }),
		]) {
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toBe("");
			expect(JSON.parse(result.stderr).admitted).toBe(false);
		}
		expect(calls).toBe(0);
	});

	test("harness failures and missing negative-control target cannot become admission", async () => {
		for (const error of [
			new Error("fixture unavailable"),
			Object.assign(new Error("coded"), { code: "SQL_FAILURE" }),
			"non-Error failure",
		]) {
			const result = await workload.runDocumentWorkloadCommand([], {
				connectionString,
				run: async () => {
					throw error;
				},
			});
			expect(result.exitCode).toBe(1);
			expect(result.stdout).toBe("");
			expect(JSON.parse(result.stderr).admitted).toBe(false);
		}
		const observed = await workload.runDocumentWorkload(connectionString);
		const result = await workload.runDocumentWorkloadCommand(["--inject-false-allow"], {
			connectionString,
			run: async () => ({
				...observed,
				evidence: {
					...observed.evidence,
					observations: observed.evidence.observations.filter((o) => o.id !== "PW-NO-GRANT"),
				},
			}),
		});
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stderr).harnessError).toBe("Missing negative control target");
		await expect(workload.rejectUnmodeledInvitation()).rejects.toThrow(
			"Unmodeled invitation operation",
		);
	}, 30000);
});

test("executable without required database emits failure, never skipped admission", async () => {
	const child = Bun.spawn(
		[process.execPath, new URL("../conformance/document-workload.ts", import.meta.url).pathname],
		{ env: { ...process.env, ROLEBOOK_POSTGRES_TEST_URL: "" }, stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exitCode).toBe(1);
	expect(stdout).toBe("");
	expect(JSON.parse(stderr)).toEqual({
		admitted: false,
		harnessError: "ROLEBOOK_POSTGRES_TEST_URL is required; conformance was not run",
	});
});
