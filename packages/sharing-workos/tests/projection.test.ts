import { Pool } from "pg";
import { projectionContract } from "../../../.github/fixtures/identity-projection/contract.js";
import { createWorkOSPostgresIdentityProjectionKit } from "../src/postgres.js";
import { createWorkOSSqliteIdentityProjectionKit } from "../src/sqlite.js";
projectionContract(
	"workos",
	createWorkOSPostgresIdentityProjectionKit,
	createWorkOSSqliteIdentityProjectionKit,
	(schema) =>
		new Pool({
			connectionString: process.env.ROLEBOOK_POSTGRES_TEST_URL,
			options: `-c search_path=${schema}`,
		}),
);
