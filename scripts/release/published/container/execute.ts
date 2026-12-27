/** Offline stage. The only one that runs consumer code, after proving that it is isolated. */
import { assertIsolated } from "./isolation.ts";
import { type ChildResult, runChild } from "./process.ts";
import { assertNode, readRequest, runTask } from "./task.ts";

await runTask(async () => {
	const request = readRequest();
	assertNode(request.node);
	await assertIsolated();
	const results: Record<string, ChildResult> = {};
	for (const { id, file } of request.programs)
		results[id] = await runChild(process.execPath, [file], {
			cwd: "/consumer",
			env: { PATH: process.env.PATH ?? "", HOME: "/tmp" },
			timeoutMs: request.timeouts.smoke,
			maxOutputBytes: 1024 * 1024,
		});
	return results;
});
