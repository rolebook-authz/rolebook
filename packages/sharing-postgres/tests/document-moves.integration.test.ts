import { expect, test, describe } from "bun:test";
import { auditDocumentMoveWorkload, documentMoveWorkload } from "@rolebook/sharing-testkit";
import { runDocumentMoves, runDocumentMovesCommand } from "../conformance/document-moves.js";
import { postgresTestUrl } from "./postgres-gate.js";
const suite = postgresTestUrl ? describe : describe.skip;
suite("v3 real PostgreSQL move/history conformance", () => {
	const connectionString = postgresTestUrl ?? "";
	test("real persisted move/history evidence admits unchanged prior profiles", async () => {
		const result = await runDocumentMoves(connectionString);
		expect(auditDocumentMoveWorkload(result.evidence)).toEqual([]);
		expect(result.evidence.moves).toHaveLength(documentMoveWorkload.cases.length);
		expect(result.evidence.boundary.history.actions.map((a) => a.generation)).toEqual([
			"9999999999999997",
			"9999999999999998",
			"10000000000000000",
			"10000000000000001",
		]);
		expect(result.evidence.history.actions.map((a) => a.generation)).toEqual([
			"9007199254740994",
			"9007199254740995",
			"9007199254740997",
			"9007199254740998",
		]);
	}, 30000);
	test("CLI emits versioned source/lock metadata", async () => {
		const result = await runDocumentMovesCommand([], { connectionString });
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		const report = JSON.parse(result.stdout);
		expect(report.profile.id).toBe("sharing-document-v3");
		expect(report.admitted).toBe(true);
		expect(report.evidence.prior.prior.observations.length).toBeGreaterThan(0);
		expect(report.lockSha256).toMatch(/^[a-f0-9]{64}$/);
		for (const hash of Object.values(report.sourceHashes)) expect(hash).toMatch(/^[a-f0-9]{64}$/);
	}, 30000);
	test.each([
		["--inject-move-effect", "MOVE_EFFECT:MV-ALLOW"],
		["--inject-history-effect", "HISTORY_RECORD:0"],
		["--inject-history-extra", "HISTORY_CARDINALITY"],
		["--inject-history-missing", "HISTORY_CARDINALITY"],
		["--inject-stale-effect", "MOVE_STALE_EFFECT"],
		["--inject-physical-missing", "PHYSICAL_HISTORY_CARDINALITY:final"],
		["--inject-physical-extra", "PHYSICAL_HISTORY_CARDINALITY:final"],
		["--inject-physical-corrupt", "PHYSICAL_HISTORY_RECORD:final:0"],
	])(
		"CLI rejects %s",
		async (flag, diagnostic) => {
			const result = await runDocumentMovesCommand([flag], { connectionString });
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toBe("");
			expect(JSON.parse(result.stdout).violations).toContain(diagnostic);
			if (flag.startsWith("--inject-physical-"))
				expect(JSON.parse(result.stdout).violations).toContain(`BOUNDARY:${diagnostic}`);
		},
		30000,
	);
});
test("v3 missing PostgreSQL fixture is failure, never skip admission", async () => {
	const result = await runDocumentMovesCommand([], { connectionString: "" });
	expect(result.exitCode).toBe(1);
	expect(result.stdout).toBe("");
	expect(JSON.parse(result.stderr).harnessError).toContain("required");
});
test("v3 CLI fails closed on arguments, toolchain and harness failure", async () => {
	const run = async () => {
		throw new Error("injected harness failure");
	};
	for (const args of [["--unknown"], ["--inject-move-effect", "--inject-history-effect"]])
		expect((await runDocumentMovesCommand(args, { run })).exitCode).toBe(1);
	expect((await runDocumentMovesCommand([], { run, bunVersion: "wrong" })).exitCode).toBe(1);
	for (const error of [new Error("injected harness failure"), "untyped failure"]) {
		const result = await runDocumentMovesCommand([], {
			connectionString: "postgresql://localhost/rolebook",
			run: async () => {
				throw error;
			},
		});
		expect(result.stdout).toBe("");
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(result.stderr).admitted).toBe(false);
	}
});
