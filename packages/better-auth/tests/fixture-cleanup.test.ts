import { describe, expect, test } from "bun:test";
import { attemptAll, captureOutcome, settleOutcome } from "./fixture-cleanup.js";

describe("fixture cleanup", () => {
	test("a failing step does not stop the later ones", async () => {
		const ran: string[] = [];
		const failures: unknown[] = [];
		await attemptAll(
			[
				() => ran.push("a"),
				() => {
					throw new Error("drop schema failed");
				},
				async () => {
					throw new Error("admin.end failed");
				},
				() => ran.push("d"),
			],
			failures,
		);
		expect(ran).toEqual(["a", "d"]);
		expect(failures.map((error) => (error as Error).message)).toEqual([
			"drop schema failed",
			"admin.end failed",
		]);
	});

	test("the test's own error wins, with the cleanup failures attached", async () => {
		const original = new Error("assertion failed");
		const outcome = await captureOutcome(async () => {
			throw original;
		});
		const cleanup = new Error("drop schema failed");
		let thrown: unknown;
		try {
			settleOutcome("fixture", outcome, [cleanup]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(original);
		const attached = (thrown as { cleanupFailures?: AggregateError }).cleanupFailures;
		expect(attached).toBeInstanceOf(AggregateError);
		expect(attached?.errors).toEqual([cleanup]);
	});

	test("a passing test fails when cleanup fails, and returns its value otherwise", async () => {
		const passed = await captureOutcome(async () => 7);
		expect(settleOutcome("fixture", passed, [])).toBe(7);
		expect(() => settleOutcome("fixture", passed, [new Error("admin.end failed")])).toThrow(
			AggregateError,
		);
	});

	test("a non-object error is rethrown unchanged", async () => {
		const outcome = await captureOutcome(async () => {
			throw "plain";
		});
		expect(() => settleOutcome("fixture", outcome, [new Error("x")])).toThrow("plain");
	});
});
