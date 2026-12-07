import { Pool } from "pg";
import { projectionContract } from "../../../.github/fixtures/identity-projection/contract.js";
import { createClerkPostgresIdentityProjectionKit } from "../src/postgres.js";
import { createClerkSqliteIdentityProjectionKit } from "../src/sqlite.js";
projectionContract(
	"clerk",
	createClerkPostgresIdentityProjectionKit,
	createClerkSqliteIdentityProjectionKit,
	(schema) =>
		new Pool({
			connectionString: process.env.ROLEBOOK_POSTGRES_TEST_URL,
			options: `-c search_path=${schema}`,
		}),
);
