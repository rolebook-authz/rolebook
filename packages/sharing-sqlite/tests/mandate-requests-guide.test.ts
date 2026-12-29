/** The complete example of the public guide runs as it is written. */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("the guide's example runs and prints what its comments say", async () => {
	const page = readFileSync(
		join(import.meta.dir, "../../../docs/site/sharing/mandate-requests.mdx"),
		"utf8",
	);
	const example = /```ts title="mandate-requests\.ts"\n(.*?)\n```/s.exec(page)?.[1];
	if (!example) throw new Error("The guide has no example");
	// Inside this package, so its imports resolve to the workspace packages.
	const directory = mkdtempSync(join(import.meta.dir, ".guide-"));
	try {
		const file = join(directory, "mandate-requests.ts");
		writeFileSync(file, example);
		const child = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ stderr, code }).toEqual({ stderr: "", code: 0 });
		const printed = [...example.matchAll(/console\.log\(.*\); \/\/ (.*)/g)].map(
			(match) => match[1],
		);
		expect(printed).toHaveLength(4);
		expect(stdout.trim().split("\n")).toEqual(printed as string[]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);
