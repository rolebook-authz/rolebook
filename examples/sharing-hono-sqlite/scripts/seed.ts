import { cliEnvironment, runCli } from "../src/cli.js";
/** `bun run seed`: two organizations, three users, two documents and an agent with two pages, after `bun run migrate`. */
import { DEFAULT_PORT, loopbackOrigin } from "../src/config.js";
import { openExample } from "../src/example.js";
import { AlreadySeededError, seed, SEED_USERS } from "../src/seed.js";

await runCli(async () => {
	const { keys, databaseFile } = cliEnvironment();
	const example = await openExample({ databaseFile, keys, origin: loopbackOrigin(DEFAULT_PORT) });
	try {
		const result = await seed(example);
		console.log(JSON.stringify(result, null, 2));
		console.log(
			`Sign in as ${Object.values(SEED_USERS)
				.map((user) => user.email)
				.join(", ")} with the local password: ${keys.seedPassword}`,
		);
	} finally {
		await example.close();
	}
}, [AlreadySeededError]);
