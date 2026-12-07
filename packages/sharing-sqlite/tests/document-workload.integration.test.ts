import { expect, test } from "bun:test";
import {
	auditDocumentWorkload,
	auditDocumentLifecycleWorkload,
	documentWorkload,
} from "@rolebook/sharing-testkit";
import {
	runDocumentWorkload,
	runDocumentWorkloadCommand,
	rejectUnmodeledInvitation,
} from "../conformance/document-workload.js";

test.each(["bun", "libsql"] as const)(
	"file-backed %s document workload satisfies v1 and v2 expectations",
	async (driver) => {
		const evidence = await runDocumentWorkload(driver);
		expect(auditDocumentLifecycleWorkload(evidence.lifecycle)).toEqual([]);
		expect(evidence.observations).toHaveLength(documentWorkload.cases.length);
		expect(auditDocumentWorkload(evidence)).toEqual([]);
		expect(
			auditDocumentWorkload({
				...evidence,
				observations: evidence.observations.map((o) =>
					o.id === "PW-NO-GRANT" ? { ...o, status: "committed", receipt: true } : o,
				),
			}),
		).toContain("FALSE_ALLOW:PW-NO-GRANT");
	},
);

// Exercise the same command boundary as the executable so error reports and exit
// codes cannot diverge from the correctness oracle while remaining untested.
test("command emits reproducibility metadata and admits actual SQL evidence", async () => {
	const result = await runDocumentWorkloadCommand([]);
	expect(result.exitCode).toBe(0);
	expect(result.stderr).toBe("");
	const report = JSON.parse(result.stdout);
	expect(report.admitted).toBe(true);
	expect(report.violations).toEqual([]);
	expect(report.runtime.bun).toBe("1.4.3");
	expect(report.runtime.sqlite.version).toBeString();
	expect(report.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
	expect(report.lockSha256).toMatch(/^[a-f0-9]{64}$/);
	expect(Object.keys(report.sourceHashes)).toHaveLength(6);
	for (const hash of Object.values(report.sourceHashes)) expect(hash).toMatch(/^[a-f0-9]{64}$/);
});

test("command negative control fails admission with the expected false-allow diagnostic", async () => {
	const result = await runDocumentWorkloadCommand(["--inject-false-allow"]);
	expect(result.exitCode).toBe(1);
	expect(result.stderr).toBe("");
	const report = JSON.parse(result.stdout);
	expect(report.negativeControl).toEqual(["--inject-false-allow"]);
	expect(report.admitted).toBe(false);
	expect(report.violations).toContain("FALSE_ALLOW:PW-NO-GRANT");
});

test("command rejects unknown arguments and wrong toolchain before database work", async () => {
	let calls = 0;
	const run = async () => {
		calls++;
		throw new Error("must not run");
	};
	for (const result of [
		await runDocumentWorkloadCommand(["--typo"], { run }),
		await runDocumentWorkloadCommand(["--inject-delete-effect", "--inject-stale-effect"], { run }),
		await runDocumentWorkloadCommand([], { run, bunVersion: "1.4.4" }),
	]) {
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(JSON.parse(result.stderr).admitted).toBe(false);
	}
	expect(calls).toBe(0);
	expect(JSON.parse((await runDocumentWorkloadCommand(["--typo"])).stderr).harnessError).toBe(
		"Unknown profile argument",
	);
});

test("command preserves harness failure diagnostics and never admits them", async () => {
	for (const error of [
		new Error("database unavailable"),
		Object.assign(new Error("coded"), { code: "SQL_FAILURE" }),
		"non-Error failure",
	]) {
		const result = await runDocumentWorkloadCommand([], {
			run: async () => {
				throw error;
			},
		});
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(JSON.parse(result.stderr)).toEqual({
			admitted: false,
			harnessError:
				typeof error === "string" ? error : "code" in error ? error.code : error.message,
		});
	}
});

test("negative control cannot silently pass when its target is missing", async () => {
	const evidence = await runDocumentWorkload();
	const result = await runDocumentWorkloadCommand(["--inject-false-allow"], {
		run: async () => ({
			...evidence,
			observations: evidence.observations.filter((o) => o.id !== "PW-NO-GRANT"),
		}),
	});
	expect(result.exitCode).toBe(1);
	expect(result.stdout).toBe("");
	expect(JSON.parse(result.stderr)).toEqual({
		admitted: false,
		harnessError: "Missing negative control target",
	});
});

test("unmodeled invitation identity fails closed", async () => {
	await expect(rejectUnmodeledInvitation()).rejects.toThrow("Unmodeled invitation operation");
});

test.each(["--inject-delete-effect", "--inject-stale-token", "--inject-stale-effect"])(
	"v2 command rejects %s",
	async (flag) => {
		const result = await runDocumentWorkloadCommand([flag]);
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
);
test("libSQL CLI identifies actual file driver and SQLite engine", async () => {
	const result = await runDocumentWorkloadCommand(["--driver=libsql"]);
	expect(result.exitCode).toBe(0);
	const report = JSON.parse(result.stdout);
	expect(report.runtime.sqlite.driver).toBe("libsql");
	expect(report.runtime.sqlite.storage).toBe("file");
	expect(report.runtime.sqlite.driverVersion).toBeString();
});
