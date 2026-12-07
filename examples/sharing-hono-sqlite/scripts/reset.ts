/** `bun run reset -- --yes`: delete the example database (only `app.db*` inside `data/`). */
import { cliEnvironment, runCli } from "../src/cli.js";
import { resetData } from "../src/reset.js";

await runCli(async () => {
	const { dataDirectory } = cliEnvironment();
	const removed = resetData({ dataDirectory, confirm: process.argv.includes("--yes") });
	console.log(removed.length === 0 ? "nothing to remove" : `removed ${removed.join(", ")}`);
});
