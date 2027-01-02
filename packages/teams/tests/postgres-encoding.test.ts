import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { Client, Pool } from "pg";
import { createSqlTeamDirectory } from "../src/sql.js";
import { traverseMembers } from "./members-of-world.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const setupUrl = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim();
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (required && (!url || !setupUrl))
	throw new Error(
		"The LATIN1 contract requires ROLEBOOK_POSTGRES_TEST_URL and ROLEBOOK_POSTGRES_SETUP_URL",
	);

// Only the setup role creates and drops the scratch database. Assertions use the
// normal contract role and a single session for the temporary tables.
async function withLatin1Database(run: (pool: Pool) => Promise<void>): Promise<void> {
	if (!url || !setupUrl) throw new Error("The LATIN1 contract needs ROLEBOOK_POSTGRES_SETUP_URL");
	const name = `rb_teams_latin1_${randomBytes(8).toString("hex")}`;
	const target = new URL(url);
	target.pathname = `/${name}`;
	const owner = new Client({ connectionString: setupUrl });
	await owner.connect();
	try {
		await owner.query(
			`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'LATIN1' LOCALE 'C' LOCALE_PROVIDER libc`,
		);
		try {
			const pool = new Pool({
				connectionString: target.toString(),
				max: 1,
				options: "-c client_encoding=UTF8",
			});
			try {
				await run(pool);
			} finally {
				await pool.end();
			}
		} finally {
			await owner.query(`DROP DATABASE ${name}`);
		}
	} finally {
		await owner.end();
	}
}

test.skipIf(!url || !setupUrl)(
	"membersOf pages LATIN1 IDs and checks the whole team",
	async () => {
		await withLatin1Database(async (pool) => {
			// A Unicode literal outside LATIN1 would fail even for valid, representable IDs.
			expect((await pool.query("SHOW server_encoding")).rows[0].server_encoding).toBe("LATIN1");
			// LATIN1 encodes ¡ as 0xA1, which a UTF-8 byte counter would mistake
			// for a continuation byte if the query skipped conversion.
			await pool.query(`
					CREATE TEMP TABLE team (tenant_id text, id text);
					CREATE TEMP TABLE team_member (tenant_id text, team_id text, user_id text);
					INSERT INTO team VALUES ('tenant', 'design');
					INSERT INTO team_member VALUES ('tenant', 'design', 'alice'),
						('tenant', 'design', repeat('¡', 128))`);
			const directory = createSqlTeamDirectory({ executor: createPgExecutor(pool) });
			const group = { type: "team", id: "design" };
			expect((await traverseMembers(directory, "tenant", group, 1)).ids).toEqual([
				"alice",
				"¡".repeat(128),
			]);
			await pool.query("INSERT INTO team_member VALUES ('tenant', 'design', repeat('¡', 129))");
			await expect(
				directory.membersOf({ tenantId: "tenant", group, limit: 1 }),
			).rejects.toMatchObject({
				code: "TEAM_RECORD_INVALID",
			});
		});
	},
	60_000,
);
