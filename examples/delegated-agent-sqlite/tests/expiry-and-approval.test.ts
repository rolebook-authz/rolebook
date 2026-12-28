import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { createDemoClock, openWithClock } from "../src/clock.js";
import { runDelegatedAgentDemo, type DelegatedAgentDemoResult } from "../src/demo.js";

describe("delegated agent demo: expiry and approval", () => {
	let result: DelegatedAgentDemoResult;
	const lines: string[] = [];

	beforeAll(async () => {
		result = await runDelegatedAgentDemo({ print: (line) => lines.push(line) });
	});

	test("the agent edits until the grant expires, and the refused edit writes nothing", () => {
		expect(result.editBeforeExpiryStatus).toBe("committed");
		expect(result.afterExpiryRefusedCode).toBe("REFUSED");
		// Expired, not revoked: only time ended this grant.
		expect(result.grantStatusAfterExpiry).toBe("expired");
		expect(result.notesAfterExpiry).toEqual({
			title: "Meeting Notes (edited at minute 9)",
			version: "2",
		});
	});

	test("a deletion waits for a second person, and the document stays until then", () => {
		expect(result.beforeApprovalCode).toBe("APPROVAL_REQUIRED");
		expect(result.selfApprovalRefusedCode).toBe("SELF_APPROVAL");
		expect(result.notesBeforeApproval).toEqual(result.notesAfterExpiry);
		expect(result.afterApprovalCode).toBe("APPROVED");
		expect(result.approvedDeleteStatus).toBe("committed");
		expect(result.finalNotes).toBeUndefined();
	});

	test("prints one line for each step, in order", () => {
		expect(lines.map((line) => line.split(" - ")[0])).toEqual([
			...Array.from({ length: 10 }, (_, index) => `${index + 1}. ok`),
			"done",
		]);
	});
});

test("the injected clock moves SQLite's time and the process time together", () => {
	const clock = createDemoClock();
	const database = openWithClock(new Database(":memory:"), clock);
	try {
		const seconds = () => {
			const statement = database.prepare("SELECT CAST(strftime('%s', 'now') AS INTEGER) AS at");
			const [row] = statement.all() as { at: number }[];
			statement.finalize?.();
			return row?.at ?? Number.NaN;
		};
		expect(Math.abs(seconds() - clock.now() / 1000)).toBeLessThan(5);
		const before = seconds();
		clock.advance(10 * 60_000);
		expect(seconds() - before).toBeGreaterThanOrEqual(600);
		expect(Math.abs(seconds() - clock.now() / 1000)).toBeLessThan(5);
	} finally {
		database.close();
	}
});
