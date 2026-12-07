import { cliEnvironment, runCli } from "../src/cli.js";
/** `bun run migrate`: create or update every table in the example database. Safe to rerun. */
import { DEFAULT_PORT, loopbackOrigin } from "../src/config.js";
import { openExample } from "../src/example.js";
import { migrate } from "../src/migrate.js";

await runCli(async () => {
	const { keys, databaseFile } = cliEnvironment();
	const example = await openExample({ databaseFile, keys, origin: loopbackOrigin(DEFAULT_PORT) });
	try {
		await migrate(example);
		console.log(`migrated ${databaseFile}`);
	} finally {
		await example.close();
	}
});
