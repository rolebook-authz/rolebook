/**
 * Runs the shared fixture corpus against the P1 entry point at `process.argv[2]` (a mutated copy
 * of src/index.ts) and prints `{ total, disagreements }` as JSON. A case that throws counts as a
 * disagreement. Run in a child process by mutation.test.ts so a broken mutant cannot affect it.
 */
import { evaluateCase, loadFixtures, type Parse } from "./fixture-loader.js";

const entry = process.argv[2];
if (entry === undefined) throw new Error("usage: mutation-worker.ts <path to index.ts>");
const mutant = (await import(entry)) as { parseP1: Parse };
const file = loadFixtures();
const disagreements: string[] = [];
for (const fixture of file.cases) {
	let mismatch: string | undefined;
	try {
		mismatch = evaluateCase(mutant.parseP1, file, fixture);
	} catch (error) {
		mismatch = `threw ${String(error)}`;
	}
	if (mismatch !== undefined) disagreements.push(fixture.id);
}
console.log(JSON.stringify({ total: file.cases.length, disagreements }));
