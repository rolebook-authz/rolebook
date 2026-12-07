/** Shared start-up for the scripts: read the environment once, fail closed, report plainly. */
import { ConfigurationError, deriveKeys, SECRET_ENV, type ExampleKeys } from "./config.js";
import { databaseFileIn, resolveDataDirectory } from "./paths.js";

export interface CliEnvironment {
	readonly keys: ExampleKeys;
	readonly dataDirectory: string;
	readonly databaseFile: string;
}

export function cliEnvironment(
	env: Readonly<Record<string, string | undefined>> = process.env,
): CliEnvironment {
	const keys = deriveKeys(env[SECRET_ENV]);
	const dataDirectory = resolveDataDirectory(env);
	return { keys, dataDirectory, databaseFile: databaseFileIn(dataDirectory) };
}

/**
 * Runs a script body. A configuration problem, or another error the scripts expect (such as seeding
 * twice), prints one line and exits 1; anything else throws.
 */
export async function runCli(
	main: () => Promise<void>,
	expected: readonly (abstract new (...args: never[]) => Error)[] = [],
): Promise<void> {
	try {
		await main();
	} catch (error) {
		if (error instanceof ConfigurationError || expected.some((type) => error instanceof type)) {
			console.error(`error: ${(error as Error).message}`);
			process.exit(1);
		}
		throw error;
	}
}
