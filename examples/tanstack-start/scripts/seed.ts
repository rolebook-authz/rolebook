/** Creates the tables and the demo data, then prints the people and the local password. */
import { ORIGIN_ENV, ROOT_ENV } from "../src/server/config.server.ts";
import { openRuntime } from "../src/server/runtime.server.ts";
import { seed } from "../src/server/seed.server.ts";
import { PEOPLE } from "../src/shared/people.ts";
import { EXAMPLE_ROOT } from "./example-root.ts";

// Seeding needs an origin only to construct Better Auth. No request is served.
const runtime = openRuntime(
	{ ...process.env, [ORIGIN_ENV]: "http://127.0.0.1", [ROOT_ENV]: EXAMPLE_ROOT },
	{ seeding: true },
);
try {
	const { people, organizations } = await seed(runtime);
	console.log(JSON.stringify({ people, organizations }));
	console.log(
		`Sign in as ${Object.values(PEOPLE)
			.map((person) => person.email)
			.join(", ")}`,
	);
	console.log(`Password: ${runtime.keys.seedPassword}`);
} finally {
	await runtime.close();
}
