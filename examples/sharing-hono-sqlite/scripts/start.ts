import { cliEnvironment, runCli } from "../src/cli.js";
/** `bun run start`: serve the example on http://127.0.0.1:$PORT (default 8787) until stopped. */
import { parsePort } from "../src/config.js";
import { serveExample } from "../src/server.js";

await runCli(async () => {
	const { keys, databaseFile } = cliEnvironment();
	const running = await serveExample({ databaseFile, keys, port: parsePort(process.env.PORT) });
	if (!(await running.example.kit.ready())) {
		await running.stop();
		console.error("error: the database is not migrated; run `bun run migrate` first");
		process.exit(1);
	}
	console.log(`listening on ${running.origin}`);
	const stop = () => {
		void running.stop().then(() => process.exit(0));
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
});
