import { expect, spyOn, test } from "bun:test";
import { runDemo } from "../src/demo.ts";

test("the demo shows each answer in order, without the network", async () => {
	const fetched = spyOn(globalThis, "fetch");
	try {
		const lines: string[] = [];
		await runDemo((line) => lines.push(line));
		const answers = lines
			.filter((line) => line.startsWith("   Answer:"))
			.map((line) => line.slice("   Answer:   ".length));
		const saved = 'Saved {"id":"atlas","title":"Atlas launch plan"}';
		expect(answers.toSpliced(5, 1)).toEqual([
			"waiting for Ari",
			"ToolGuardError: This tool call needs an approval that has not been given.",
			saved,
			saved,
			"waiting for Ari",
			"This tool call is not allowed.",
		]);
		// Step 6 is the one that the first change in the README changes.
		expect(["waiting for Ari", 'Saved {"id":"budget","title":"Budget 2027"}']).toContain(
			answers[5] ?? "",
		);
		expect(fetched).not.toHaveBeenCalled();
	} finally {
		fetched.mockRestore();
	}
});
